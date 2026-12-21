// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
import { ResourceTemplate, type McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { BRIDGE_PROTOCOL_VERSION, anchoredStateDir, computeScanVersion, normalizeCapabilityReport, type Bridge, type BridgeClientEvent, type CapabilityReport } from "./bridge.js";
import { TOOL_REQUIREMENTS, evaluateTool } from "./probe/requirements.js";
import { availabilityFor } from "./host/polyfillCatalog.js";
import { wrapGameResultBody, wrapGameValue } from "./security/envelope.js";
import {
  confirmationRefusalMessage,
  confirmationWarnings,
  requiresConditionalConfirmation,
  requiresStaticConfirmation,
  tierForCall,
  tierForTool,
  type ConfirmationTier,
} from "./security/confirmation.js";
import { ClientRateLimiter, RATE_LIMITED_TOOLS } from "./security/rateLimit.js";
import { hashArgs, readAuditTail, recordAudit } from "./security/auditLog.js";
import { ProbeRunner, type ProbeReport } from "./probe/runner.js";
import { explainMissing, resolveCapabilities } from "./capabilities.js";
import {
  HostError,
  focus as hostFocus,
  isHostError,
  launchUri as hostLaunchUri,
  listRoblox as hostListRoblox,
  restart as hostRestart,
  host_close_roblox as hostCloseRobloxDefault,
  sendClick as hostSendClick,
  sendKey as hostSendKey,
  sendType as hostSendType,
  type FocusTarget,
} from "./host/windows.js";
import { captureWindow as hostCaptureWindow, captureVideo as hostCaptureVideo } from "./host/screenshot.js";
import { compatFor, compatSummary, executorsWithCapability, listExecutors } from "./host/executorCompat.js";
import { ScriptLibrary, type ScriptRunOptions, type ScriptRunResult, type SaveResult, type ScriptSummary } from "./multi/scriptLibrary.js";
import { ResultCache, cacheKeyFor } from "./perf/cache.js";
import { resolvePropertyList } from "./analyze/propertyCatalog.js";
import { buildCompletenessReport, renderExplorerSummary, type HistogramInput } from "./analyze/explorerReport.js";
import { renderTree, type TreeFormat } from "./analyze/treeRender.js";
import { beautifyLuau } from "./analyze/beautify.js";
import { outlineLuau } from "./analyze/outline.js";
import { renderReport } from "./analyze/report.js";
import { buildRemoteInventory, renderRemoteInventory } from "./analyze/inventory.js";
import { GameProfileStore } from "./analyze/profile.js";
import { analyzeSource } from "./analyze/sourceAnalyzer.js";
import { disassembleBytecode, parseBytecode } from "./analyze/bytecode.js";
import { RemoteShadowStore, type StoredEvent } from "./multi/remoteShadow.js";
import { RemoteSchemaLearner, normalizeRemotePath } from "./multi/remoteSchema.js";
import { buildReferenceGraph, queryRemote, queryScript, queryRequires, type RemoteSchemaLike } from "./analyze/referenceGraph.js";
import { buildBrief, type BriefInput } from "./analyze/brief.js";
import { compactTree, compactProfile } from "./analyze/compact.js";
import { COOKBOOK, findCookbookEntry } from "./analyze/cookbook.js";
import { diffPngBase64 } from "./analyze/imageDiff.js";
import { detectAutoexecTargets, installAutoexec, type AutoexecTarget } from "./host/autoexecInstall.js";
import { UndoLedger } from "./multi/undoLedger.js";
import { WatcherEngine, type WatcherSpec } from "./multi/watchers.js";
import { JobRegistry, type CancelOutcome, type JobRecord, type JobStep } from "./multi/jobRegistry.js";
import { ScriptCorpus } from "./multi/corpus.js";
import { VirtualFS } from "./host/vfs.js";
import {
  isSaveinstanceRetrieveError,
  locateSaveinstanceExport,
  retrieveSaveinstanceExport,
  type LocateOptions,
  type LocateResult,
  type RetrieveResult,
  type WriteVfsLike,
} from "./host/saveinstanceRetrieve.js";
import {
  extractSaveinstanceBytecode as extractSaveinstanceBytecodeDefault,
  type BytecodeExtractResult,
} from "./host/saveinstanceBytecode.js";
import { screenToWorldRay, worldToScreen as projectWorldToScreen, type CameraCFrameLike, type Vec3Like } from "./analyze/projection.js";
import { harvestScripts, type HarvestDeps, type HarvestManifest } from "./multi/harvest.js";
import { lookupClass, lookupMember, searchApi } from "./analyze/apiCatalog.js";
import { summarizeFlow } from "./analyze/flowSummary.js";
import { buildCallGraph } from "./analyze/callGraph.js";
import { toReplayCode } from "./analyze/flowReplay.js";
import { findDeadRemotes } from "./analyze/deadRemotes.js";
import { guardApiUsage } from "./analyze/apiGuard.js";
import { buildRemoteTemplates, findTemplate, renderArgsLuau, resolveTemplateOptions } from "./analyze/remoteTemplate.js";
import { correlateResponses } from "./analyze/causalWatch.js";
import { hintForError } from "./analyze/errorHints.js";
import { reportCoverage, renderCoverageMarkdown } from "./analyze/coverage.js";
import {
  buildDeepLink as defaultBuildDeepLink,
  createRobloxWebClient,
  resolveJoinInput as defaultResolveJoinInput,
  type DeepLinkResult,
  type PickPreference,
} from "./host/robloxWeb.js";

type Args = Record<string, unknown>;

/** Injectable host (Windows) control surface; defaults are the real windows/screenshot modules. */
export interface HostDeps {
  platform?: string;
  listRoblox?: () => Promise<unknown>;
  focus?: (target: FocusTarget) => Promise<unknown>;
  restart?: (pid: number, opts?: { waitMs?: number; force?: boolean }) => Promise<unknown>;
  closeRoblox?: (pid: number, opts?: { waitMs?: number }) => Promise<unknown>;
  launchUri?: (uri: string) => Promise<unknown>;
  sendClick?: (args: { x: number; y: number; button?: "left" | "right" | "middle"; pid?: number; hwnd?: number }) => Promise<unknown>;
  sendKey?: (args: { key?: string; vk?: number; pid?: number; hwnd?: number }) => Promise<unknown>;
  sendType?: (args: { text: string; pid?: number; hwnd?: number }) => Promise<unknown>;
  captureWindow?: (hwnd: number, opts?: { maxWidth?: number }) => Promise<{
    mimeType: string; dataBase64: string; width: number; height: number;
    captureMethod?: string; blankSuspected?: boolean;
  }>;
  captureVideo?: (opts: { pid?: number; hwnd?: number; durationMs?: number; fps?: number; maxFrames?: number; maxWidth?: number }) => Promise<unknown>;
}

/** Result-cache TTLs for instance_tree / snapshot_take (round3 wiring). */
export const TREE_CACHE_TTL_MS = 10_000;
export const SNAPSHOT_CACHE_TTL_MS = 30_000;

/** Injectable Roblox web surface; defaults come from createRobloxWebClient(). */
export interface WebDeps {
  placeInfo?: (placeId: number) => Promise<unknown>;
  servers?: (placeId: number, opts?: { sortOrder?: "Asc" | "Desc"; limit?: number; cursor?: string | null }) => Promise<unknown>;
  serversPage?: (placeId: number, opts?: { sortOrder?: "Asc" | "Desc"; limit?: number; cursor?: string | null }) => Promise<unknown>;
  searchGames?: (keyword: string, opts?: { limit?: number }) => Promise<unknown>;
  pickServer?: (placeId: number, opts?: { prefer?: PickPreference; limit?: number; sortOrder?: "Asc" | "Desc" }) => Promise<unknown>;
  getCharts?: (opts?: { sort?: string; sortId?: string; limit?: number }) => Promise<unknown>;
  getChartsPage?: (opts?: { sort?: string; sortId?: string; limit?: number }) => Promise<unknown>;
  assetInfo?: (assetId: number) => Promise<unknown>;
}

/** Structural slice of GameProfileStore used by game_profile_report/game_profile (real class satisfies it). */
export interface GameProfileStoreLike {
  get(placeId: string | number): Promise<unknown>;
  ingest?(placeId: string | number, input: unknown): Promise<unknown>;
  search?(query: string, opts?: { kinds?: string[]; limit?: number }): Promise<unknown>;
  diff?(placeIdA: string | number, placeIdB: string | number): Promise<unknown>;
  list?(): Promise<unknown>;
  prune?(opts?: { maxProfiles?: number; maxAgeMs?: number }): Promise<unknown>;
  listHistory?(placeId: string | number): Promise<unknown>;
  diffHistory?(placeId: string | number, indexA?: number, indexB?: number): Promise<unknown>;
  whatChanged?(placeId: string | number, fromIndex?: number, toIndex?: number): Promise<unknown>;
}

/** Structural slice of ScriptLibrary used by the library tools (real class satisfies it). */
export interface ScriptLibraryLike {
  save(name: string, source: string, opts?: { autoRun?: boolean }): Promise<SaveResult>;
  list(): Promise<ScriptSummary[]>;
  run(name: string, opts?: ScriptRunOptions): Promise<ScriptRunResult>;
  get?(name: string): Promise<{ source?: unknown } | null>;
  onClientScan?(clientKey: string): Promise<{ clientKey: string; jobs: Array<{ name: string; code: string }>; delivered: number; skipped?: "autorun_disabled" }>;
  runAutoexecFor?(clientKey: string, opts?: { timeoutMs?: number }): Promise<{ clientKey: string; results: unknown[]; skipped?: "autorun_disabled" }>;
  readonly autoexecEnabled?: boolean;
}

/** Structural slice of RemoteShadowStore used by remote_shadow_* (real class satisfies it). */
export interface RemoteShadowStoreLike {
  record(evt: Record<string, unknown>): { id: number };
  recordMany?(events: unknown[], opts?: { clientKey?: string }): { stored: number; skipped: number };
  query(filter?: Record<string, unknown>): unknown[];
  stats(): unknown;
}

/** Structural slice of WatcherEngine used by watch_* (real class satisfies it). */
export interface WatcherEngineLike {
  start(spec: WatcherSpec): { watcherId: string };
  stop(watcherId: string): boolean;
  list(): unknown[];
  events(watcherId: string, opts?: { sinceId?: number; limit?: number }): { events: unknown[]; truncated: boolean };
}

/** Structural slice of JobRegistry used by job_* (real class satisfies it). */
export interface JobRegistryLike {
  start(kind: string, payload?: unknown, opts?: { clientKey?: string; timeoutMs?: number; steps?: JobStep[]; stopOnError?: boolean; delayMs?: number }): { jobId: string };
  status(jobId: string): JobRecord | null;
  cancel(jobId: string): boolean;
  /** Typed cancel result (real JobRegistry.cancelOutcome); optional on fakes (MB-52). */
  cancelOutcome?(jobId: string): CancelOutcome;
  /** Long-poll wait (real JobRegistry.waitFor); optional on fakes. */
  waitFor?(jobId: string, timeoutMs?: number): Promise<JobRecord>;
}

/** Structural slice of ScriptCorpus used by harvest sink + scripts_search_corpus. */
export interface ScriptCorpusLike {
  put(placeId: string, scriptPath: string, source: string): Promise<unknown>;
  search(opts: { query: string; placeId?: string; limit?: number; caseSensitive?: boolean }): Promise<unknown[]>;
  searchSemantic?(query: string, opts?: { placeId?: string; limit?: number }): Promise<unknown[]>;
  searchConstants?(query: string, opts?: { placeId?: string; limit?: number }): Promise<unknown[]>;
  list?(placeId?: string): Promise<unknown[]>;
  get?(placeId: string, scriptPath: string): Promise<string | null>;
}

/** Additive third parameter for registerTools; every field is optional. */
/** Structural VirtualFS subset for file_read/file_write/file_list (real VirtualFS satisfies it). */
export interface FileVfsLike {
  readfile(filePath: string): Promise<string>;
  writefile(filePath: string, contents: string): Promise<void>;
  listfiles(folderPath?: string): Promise<string[]>;
}

export interface RegisterToolsDeps {
  host?: HostDeps;
  web?: WebDeps;
  platform?: string;
  buildDeepLink?: (input: { placeId: number; gameInstanceId?: string; launchData?: string; format?: "roblox" | "legacy" }) => DeepLinkResult;
  /** Script library instance (server DI); default created with store .roblox-mcp/library when absent. */
  library?: ScriptLibraryLike;
  /** Result cache instance (server DI); default created inside registerTools when absent. */
  cache?: ResultCache<unknown>;
  /** Store dir for the default library when deps.library is absent. */
  libraryStoreDir?: string;
  /** Game-profile store instance (server DI); default-constructed (.roblox-mcp/profiles) when absent. */
  gameProfileStore?: GameProfileStoreLike;
  /** Alias for gameProfileStore (either dep name is accepted). */
  profileStore?: GameProfileStoreLike;
  /** Store dir for the default profile store when no profile store dep is supplied. */
  profileStoreDir?: string;
  /** Remote-shadow store instance (server DI); default-constructed (store defaults) when absent. */
  remoteShadowStore?: RemoteShadowStoreLike;
  /** Alias for remoteShadowStore (either dep name is accepted). */
  shadowStore?: RemoteShadowStoreLike;
  /** Shared probe runner for executor_selftest (presence tier unless deep). */
  probeRunner?: { runForClient(clientKey: string, scanVersion: string, opts?: { deep?: boolean; force?: boolean }): Promise<ProbeReport>; run?: (clientKey: string, scanVersion: string, opts?: { deep?: boolean; force?: boolean }) => Promise<ProbeReport> };
  /** Bound (ms) for executor_capabilities awaiting probes after a scan; default 20000. Tests may shrink it. */
  capsProbeAwaitMs?: number;
  /** Shared latest-probe-report map (server wiring writes, meta tools read). */
  probeReports?: Map<string, ProbeReport>;
  /** Shared per-client capability reports (server wiring writes from bridge events). */
  capabilitiesByClient?: Map<string, CapabilityReport>;
  /** Override ROBLOX_MCP_DYNAMIC_TOOLS env (false = everything enabled, apply is a no-op). */
  dynamicTools?: boolean;
  /** Undo ledger for instance mutations (server DI); default in-memory when absent. */
  undoLedger?: UndoLedger;
  /** Share-link-aware join resolver (robloxWeb.resolveJoinInput); default real impl. */
  resolveJoinInput?: typeof defaultResolveJoinInput;
  /** Watcher engine instance (server DI); default constructed over the bridge when absent. */
  watcherEngine?: WatcherEngineLike;
  /** Async job registry instance (server DI); default constructed over the bridge when absent. */
  jobRegistry?: JobRegistryLike;
  /** Script corpus instance (server DI); default constructed over a VirtualFS at corpusStoreDir when absent. */
  corpus?: ScriptCorpusLike;
  /** Alias for corpus. */
  scriptCorpus?: ScriptCorpusLike;
  /** Root dir for the default corpus VirtualFS (default ".roblox-mcp/corpus"). */
  corpusStoreDir?: string;
  /** VFS destination for saveinstance_retrieve exports (server DI); default VirtualFS at exportsStoreDir. */
  exportsVfs?: WriteVfsLike;
  /** Alias for exportsVfs. */
  saveinstanceVfs?: WriteVfsLike;
  /** Root dir for the default exports VirtualFS (default ".roblox-mcp"; exports land under exports/). */
  exportsStoreDir?: string;
  /** VirtualFS override for file_read/file_write/file_list (tests); default resolves the bridge's own /fs sandbox. */
  vfs?: FileVfsLike;
  /** Per-client VirtualFS resolver for file_* tools (tests); default uses the bridge's per-client /fs sandbox when available. */
  vfsForClient?: (clientKey: string | null) => FileVfsLike;
  /** Injectable saveinstance locate step (tests); default locateSaveinstanceExport. */
  locateSaveinstance?: (opts: LocateOptions) => Promise<LocateResult>;
  /** Injectable saveinstance retrieve step (tests); default retrieveSaveinstanceExport. */
  retrieveSaveinstance?: (loc: { path: string; size?: number }, opts: Parameters<typeof retrieveSaveinstanceExport>[1]) => Promise<RetrieveResult>;
  /** Injectable saveinstance bytecode extraction step (tests); default extractSaveinstanceBytecode. */
  extractSaveinstanceBytecode?: (input: Parameters<typeof extractSaveinstanceBytecodeDefault>[0]) => Promise<BytecodeExtractResult>;
  /** Mutable durability status surfaced additively by executor_status (server DI in src/server.ts writes {savedAt, restored, filePath?}). */
  durabilityState?: { savedAt?: number | null; restored?: boolean; filePath?: string };
  /** Loader source for autoexec_install (tests); default reads <cwd>/roblox/loader.lua at call time. */
  autoexecLoaderSource?: string | (() => string);
  /** Injectable autoexec target detection (tests); default detectAutoexecTargets. */
  detectAutoexecTargets?: (opts?: { platform?: string; env?: Record<string, string | undefined> }) => AutoexecTarget[];
  /** Injectable autoexec installer (tests); default installAutoexec. */
  installAutoexec?: typeof installAutoexec;
}

/** Structural handle: real SDK RegisteredTool or a fake in tests. */
export interface RegisteredToolHandle {
  enabled: boolean;
  enable(): void;
  disable(): void;
}

export interface ToolEnablementEntry { name: string; enabled: boolean; reasons: string[] }

export type CapabilityReportLike = CapabilityReport | { present?: Record<string, string>; executor?: string; scannedAt?: string; missing?: string[] } | Record<string, string> | null | undefined;
export type ProbeResultInput = ProbeReport | Record<string, "pass" | "fail" | "skipped"> | null | undefined;

export interface EnablementContext {
  platform: string;
  clients?: Array<{ clientKey?: unknown; active?: unknown; selected?: unknown; connected?: unknown; [k: string]: unknown }>;
  authoritativeKey?: string | null;
  capabilitiesByClient?: Map<string, CapabilityReportLike> | Record<string, CapabilityReportLike>;
  probeResultsByClient?: Map<string, ProbeResultInput> | Record<string, ProbeResultInput>;
  /** Direct authoritative present-map fallback (single-client convenience). */
  present?: Record<string, string> | null;
  /** Direct authoritative probe-results fallback. */
  probeResults?: Record<string, "pass" | "fail" | "skipped"> | null;
  dynamicTools?: boolean;
}

export interface EnablementResult {
  dynamicTools: boolean;
  authoritativeKey: string | null;
  tools: ToolEnablementEntry[];
  enabled: string[];
  disabled: ToolEnablementEntry[];
}

export function dynamicToolsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.ROBLOX_MCP_DYNAMIC_TOOLS !== "0";
}

function fromMapOrRecord<V>(input: Map<string, V> | Record<string, V> | undefined, key: string): V | undefined {
  if (!input) return undefined;
  if (input instanceof Map) return input.get(key);
  return (input as Record<string, V>)[key];
}

function presentOf(input: CapabilityReportLike): Record<string, string> | null {
  if (!input || typeof input !== "object") return null;
  const rec = input as Record<string, unknown>;
  if (rec.present && typeof rec.present === "object" && !Array.isArray(rec.present)) return rec.present as Record<string, string>;
  // Plain present-map form.
  if (Object.values(rec).every((v) => typeof v === "string")) return input as Record<string, string>;
  return null;
}

export function probeResultsRecord(input: ProbeResultInput): Record<string, "pass" | "fail" | "skipped"> | null {
  if (!input || typeof input !== "object") return null;
  const rec = input as Record<string, unknown>;
  if (Array.isArray(rec.probes)) {
    const out: Record<string, "pass" | "fail" | "skipped"> = {};
    for (const p of rec.probes as Array<{ name?: unknown; status?: unknown }>) {
      if (typeof p.name === "string" && (p.status === "pass" || p.status === "fail" || p.status === "skipped")) out[p.name] = p.status;
    }
    return out;
  }
  const out: Record<string, "pass" | "fail" | "skipped"> = {};
  for (const [k, v] of Object.entries(rec)) if (v === "pass" || v === "fail" || v === "skipped") out[k] = v;
  return out;
}

/**
 * Compute per-tool enablement for the AUTHORITATIVE client only (never a
 * union across clients). Meta tools are always enabled. With dynamic tools
 * off (ROBLOX_MCP_DYNAMIC_TOOLS=0) every registered tool is enabled.
 */
export function computeEnabled(ctx: EnablementContext): EnablementResult {
  const dynamicTools = ctx.dynamicTools ?? dynamicToolsEnabled();
  const names = Object.keys(TOOL_REQUIREMENTS);
  if (!dynamicTools) {
    const tools = names.map((name) => ({ name, enabled: true, reasons: [] as string[] }));
    return { dynamicTools, authoritativeKey: ctx.authoritativeKey ?? null, tools, enabled: tools.map((t) => t.name), disabled: [] };
  }
  let authoritativeKey: string | null;
  if (ctx.authoritativeKey !== undefined) authoritativeKey = ctx.authoritativeKey;
  else {
    const clients = ctx.clients ?? [];
    const pick = clients.find((c) => c.active === true) ?? clients.find((c) => c.selected === true);
    authoritativeKey = pick && typeof pick.clientKey === "string" ? pick.clientKey : null;
  }
  const capsEntry = authoritativeKey ? fromMapOrRecord(ctx.capabilitiesByClient, authoritativeKey) : undefined;
  const present = authoritativeKey ? (presentOf(capsEntry) ?? ctx.present ?? null) : (ctx.present ?? null);
  const listed = authoritativeKey && ctx.clients ? ctx.clients.some((c) => c.clientKey === authoritativeKey) : false;
  const clientPresent = authoritativeKey !== null && (listed || capsEntry !== undefined || present !== null || ctx.present != null);
  const probeInput = authoritativeKey ? fromMapOrRecord(ctx.probeResultsByClient, authoritativeKey) : undefined;
  const probeResults = probeInput !== undefined ? probeResultsRecord(probeInput) : (ctx.probeResults ?? null);
  const polyfillNames = new Set<string>();
  if (present) {
    for (const e of availabilityFor(present)) {
      if (e.status === "polyfill" || e.status === "bridge" || e.status === "native") polyfillNames.add(e.name.toLowerCase());
    }
  }
  const tools: ToolEnablementEntry[] = names.map((name) => {
    const req = TOOL_REQUIREMENTS[name];
    if (req.kind === "meta") return { name, enabled: true, reasons: [] };
    const r = evaluateTool(req, {
      platform: ctx.platform,
      clientPresent,
      present,
      probeResults,
      polyfillAvailable: (n: string) => polyfillNames.has(n.toLowerCase()),
    });
    return { name, enabled: r.enabled, reasons: [...r.reasons] };
  });
  return {
    dynamicTools, authoritativeKey, tools,
    enabled: tools.filter((t) => t.enabled).map((t) => t.name),
    disabled: tools.filter((t) => !t.enabled),
  };
}

/**
 * Apply enablement entries to RegisteredTool handles. The SDK's
 * enable()/disable() -> update() auto-emits notifications/tools/list_changed
 * (mcp.js update/sendToolListChanged, verified); when >1 handle toggles and a
 * server is supplied the per-toggle notifications are coalesced into one by
 * briefly shadowing server.sendToolListChanged. Dynamic-off is a no-op.
 */
export function applyEnablement(
  handles: Map<string, RegisteredToolHandle> | Record<string, RegisteredToolHandle>,
  entriesOrCtx: ToolEnablementEntry[] | EnablementResult | EnablementContext,
  opts: { server?: { sendToolListChanged?: () => void } | null; dynamicTools?: boolean } = {},
): { changed: string[]; enabled: string[]; disabled: string[]; dynamicTools: boolean } {
  const entries: ToolEnablementEntry[] = Array.isArray(entriesOrCtx)
    ? entriesOrCtx
    : "tools" in entriesOrCtx && Array.isArray((entriesOrCtx as EnablementResult).tools)
      ? (entriesOrCtx as EnablementResult).tools
      : computeEnabled(entriesOrCtx as EnablementContext).tools;
  const dynamicTools = opts.dynamicTools ?? dynamicToolsEnabled();
  const getHandle = (name: string): RegisteredToolHandle | undefined =>
    handles instanceof Map ? handles.get(name) : (handles as Record<string, RegisteredToolHandle>)[name];
  if (!dynamicTools) {
    const enabled: string[] = []; const disabled: string[] = [];
    for (const e of entries) { const h = getHandle(e.name); const on = h ? h.enabled !== false : e.enabled; (on ? enabled : disabled).push(e.name); }
    return { changed: [], enabled, disabled, dynamicTools };
  }
  const toggles = entries.filter((e) => {
    const h = getHandle(e.name);
    return h !== undefined && (h.enabled !== false) !== e.enabled;
  });
  const applyOne = (e: ToolEnablementEntry): void => {
    const h = getHandle(e.name);
    if (!h) return;
    if (e.enabled) { if (typeof h.enable === "function") h.enable(); else h.enabled = true; }
    else { if (typeof h.disable === "function") h.disable(); else h.enabled = false; }
  };
  const server = opts.server ?? null;
  if (server && typeof server.sendToolListChanged === "function" && toggles.length > 1) {
    const orig = server.sendToolListChanged.bind(server);
    let shadowed = false;
    try { (server as { sendToolListChanged?: () => void }).sendToolListChanged = () => undefined; shadowed = true; } catch { shadowed = false; }
    try { for (const e of toggles) applyOne(e); }
    finally {
      if (shadowed) { try { delete (server as { sendToolListChanged?: unknown }).sendToolListChanged; } catch { /* best-effort */ } }
    }
    try { orig(); } catch { /* pre-connect no-op in SDK; swallow defensively */ }
  } else {
    for (const e of toggles) applyOne(e);
  }
  return {
    changed: toggles.map((t) => t.name),
    enabled: entries.filter((e) => getHandle(e.name)?.enabled !== false).map((e) => e.name),
    disabled: entries.filter((e) => getHandle(e.name)?.enabled === false).map((e) => e.name),
    dynamicTools,
  };
}

type ToolResult =
  | { content: { type: "text"; text: string }[]; isError?: boolean }
  | { content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[]; isError?: boolean };

export function textResult(value: unknown, isError = false): ToolResult {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? "null";
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}
function errResult(message: string, code?: string): ToolResult {
  return textResult(code ? { ok: false, error: message, code } : { ok: false, error: message }, true);
}

export interface GateResult { ok: boolean; message?: string; present?: string[]; missing?: string[]; noScan?: boolean }

/**
 * Capability gate. `required` is a list of alternative names: at least one must
 * be present (case-insensitive, typeof != "nil") in the cached scan report.
 * No scan at all => not ok, instructing the user to load the loader and scan.
 * Never invents executor functions; only checks names actually reported.
 */
export interface GateOptions { toolName?: string; clientKey?: string | null }

export function gate(required: string[] = [], report?: CapabilityReport | null, opts: GateOptions = {}): GateResult {
  if (!report) {
    return {
      ok: false, noScan: true,
      message: "No capability scan cached yet. Paste the loader (GET /loader.lua) into your executor, run it so it polls the bridge, then call executor_capabilities (scan) before using this tool.",
    };
  }
  const presentKeys = Object.entries(report.present ?? {})
    .filter(([, v]) => v !== "nil" && v !== "undefined" && v !== "")
    .map(([k]) => k);
  if (required.length === 0) return { ok: true, present: presentKeys };
  const lower = new Set(presentKeys.map((k) => k.toLowerCase()));
  if (required.some((r) => lower.has(r.toLowerCase()))) return { ok: true, present: presentKeys };
  // Executor-specific, data-driven message (names the real executor from the
  // scan/bridge clientKey, lists exactly the searched canonical APIs, and
  // suggests a working alternative) — never a hardcoded executor or invented API.
  const inferredTool =
    opts.toolName ??
    Object.entries(REQUIRED).find(([, req]) =>
      req.length === required.length && req.every((r, i) => r.toLowerCase() === required[i]?.toLowerCase()),
    )?.[0];
  let message: string;
  try {
    message = explainMissing(inferredTool ?? "unknown_tool", resolveCapabilities(report), {
      clientKey: opts.clientKey ?? null,
      report,
      required,
    });
  } catch {
    message = `Required executor API not detected (need any of: ${required.join(", ")}). Detected present: [${presentKeys.join(", ")}]. Missing: [${required.join(", ")}]. Detected executor: ${report.executor ?? "unknown"} scannedAt ${report.scannedAt}. Not dispatching a guessed call.`;
  }
  // Additive hook-free hint (text only; gate verdict unchanged).
  if (inferredTool && (inferredTool.startsWith("remote_spy") || inferredTool === "remote_events")) {
    message += " Hook-free fallback: remote_spy_poll samples instance-tree signatures with no hooks installed (inferred activity only) and needs no hookmetamethod/hookfunction.";
  }
  return {
    ok: false, present: presentKeys, missing: required,
    message,
  };
}
export const checkCapabilityGate = gate;

/** executor_execute preflight: documented destructive-pattern list (static scan, no execution). */
export const PREFLIGHT_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
  { name: "game_destroy", pattern: /\b(game|DataModel)\b[^;\n]{0,40}:\s*Destroy\s*\(/ },
  { name: "os_exit", pattern: /\bos\s*\.\s*exit\s*\(/ },
  { name: "loadstring_remote_url", pattern: /\bloadstring\s*\(\s*['"]https?:\/\// },
  { name: "loadstring_httpget", pattern: /\bloadstring\s*\([^)]*HttpGet\s*\(/ },
  { name: "service_remove", pattern: /\b(GetService|game)\b[^;\n]{0,60}:\s*Remove\s*\(/ },
  { name: "mass_destroy_descendants", pattern: /GetDescendants\s*\(\)[\s\S]{0,160}:\s*(Destroy|Remove)\s*\(/ },
  { name: "kick_or_ban", pattern: /:\s*(Kick|Ban)\s*\(/ },
  { name: "shutdown", pattern: /:\s*Shutdown\s*\(|\bshutdown\s*\(/ },
];

/** Return names of preflight patterns matched by `code` (empty when clean / non-string). */
export function preflightScan(code: unknown): string[] {
  if (typeof code !== "string") return [];
  const hits: string[] = [];
  for (const p of PREFLIGHT_PATTERNS) if (p.pattern.test(code)) hits.push(p.name);
  return hits;
}

/** Causal window clamp for remote_fire{causal}: default 1500ms, clamped 250..5000. */
export function clampCausalWindowMs(v: unknown): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return 1500;
  return Math.min(5000, Math.max(250, Math.floor(v)));
}

/** Store sequence of a shadow event (`id`/`receivedAtSeq` on the real store, `seq` on fakes). */
export function shadowSeqOf(e: unknown): number | undefined {
  if (e === null || typeof e !== "object" || Array.isArray(e)) return undefined;
  const r = e as Record<string, unknown>;
  for (const k of ["id", "receivedAtSeq", "seq"]) {
    const v = r[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return undefined;
}

/**
 * Usable epoch-ms timestamp of a shadow event, or undefined. Real shadow
 * events carry `gameTime` = loader `os.clock()` seconds (CPU time, not wall
 * epoch), which is NOT alignable to Date.now(); only values that look like
 * epoch ms (>=1e11) or epoch seconds (>=1e8, converted) count as usable.
 */
export function shadowEventTimeMs(e: unknown): number | undefined {
  if (e === null || typeof e !== "object" || Array.isArray(e)) return undefined;
  const r = e as Record<string, unknown>;
  const t = r["t"];
  if (typeof t === "number" && Number.isFinite(t) && t >= 1e11) return t;
  const gt = r["gameTime"] ?? r["when"];
  if (typeof gt === "number" && Number.isFinite(gt)) {
    if (gt >= 1e11) return gt;
    if (gt >= 1e8) return gt * 1000;
  }
  return undefined;
}

/** Flow-template method for a shadow event: explicit `method`, else derived from remoteClass. */
export function shadowMethodOf(e: unknown): string {
  if (e !== null && typeof e === "object" && !Array.isArray(e)) {
    const r = e as Record<string, unknown>;
    if (typeof r["method"] === "string" && r["method"].length > 0) return r["method"];
    const cls = typeof r["remoteClass"] === "string" ? r["remoteClass"]
      : typeof r["className"] === "string" ? r["className"]
      : typeof r["class"] === "string" ? r["class"] : "";
    switch (cls) {
      case "RemoteFunction": return "InvokeServer";
      case "BindableFunction": return "Invoke";
      case "BindableEvent": return "Fire";
      case "RemoteEvent":
      case "UnreliableRemoteEvent": return "FireServer";
      default: return cls.length > 0 ? cls : "FireServer";
    }
  }
  return "FireServer";
}

/** Map a stored shadow event to the {t?,remote,method,args} flow shape consumed by remoteTemplate/causalWatch. */
export function shadowToFlowEvent(e: unknown): { t?: number; remote: string; method: string; args: unknown[] } | null {
  if (e === null || typeof e !== "object" || Array.isArray(e)) return null;
  const r = e as Record<string, unknown>;
  const remoteRaw = r["remotePath"] ?? r["path"] ?? r["remote"];
  if (typeof remoteRaw !== "string" || remoteRaw.length === 0) return null;
  const t = shadowEventTimeMs(e);
  return {
    ...(t !== undefined ? { t } : {}),
    remote: remoteRaw,
    method: shadowMethodOf(e),
    args: Array.isArray(r["args"]) ? r["args"] : r["args"] === undefined ? [] : [r["args"]],
  };
}

// ---------------------------------------------------------------------------
// Tools <-> loader contract (canonical tagged-prop shape).
//
// Loader deserializeValue (roblox/loader.lua, remote_fire + Drawing props)
// rebuilds Luau values from tagged tables:
//   {__type:"Vector3",x,y,z} {__type:"Vector2",x,y}
//   {__type:"Color3",r,g,b} {__type:"UDim2",xScale,xOffset,yScale,yOffset}
//   {__type:"UDim",scale,offset} {__type:"Rect",minX,minY,maxX,maxY}
//   {__type:"CFrame",components[12]} (or x,y,z)
//   {__type:"Enum",enum,item} | {__type:"EnumItem",name,value}
//   {__type:"BrickColor",number} (or color=<tagged Color3>)
//   {__type:"Instance",path}
// instance_set_properties/instance_create loader decodePropertyValue only
// rebuilds the subset {Vector3,Vector2,Color3,UDim2,UDim}.
// Tools layer validates + canonicalizes these shapes BEFORE dispatch so
// malformed client shapes fail typed (invalid_argument), never as a silent
// partial ok:true with per-prop loader errors. Loader-side per-prop results
// are preserved for well-formed calls that fail at assignment time.
// Array sugar (drawing only): From/To/Position/Size [x,y] -> tagged Vector2 ([x,y,z] drops z);
// Color / *Color [r,g,b] -> tagged Color3.
// ---------------------------------------------------------------------------

/** Loader HANDLERS kinds in roblox/loader.lua (job_start allowlist). */
export const LOADER_JOB_KINDS: string[] = [
  "execute", "instance_tree", "gethui_tree", "instance_search", "instance_properties",
  "instance_find", "class_histogram", "services_inventory", "remote_list", "remote_fire",
  "remote_spy_start", "remote_spy_stop", "remote_events", "shadow_start", "shadow_stop",
  "shadow_events", "bindable_listen", "script_list", "script_search", "script_decompile",
  "screenshot", "click", "key_press", "type_text", "console_read", "console_clear",
  "snapshot_take", "wait_for", "fpscap_get", "fpscap_set", "thread_identity_get",
  "thread_identity_set", "actors_list", "metatable_inspect", "hidden_props",
  "signal_extras", "teleport_queue_read", "teleport_queue_clear", "script_provenance",
  "status_pill", "ui_text", "scan", "shutdown", "game_info", "teleport_to_place", "server_hop",
  "remote_spy_poll", "services_list", "modules_list", "module_dump", "tags_attributes",
  "gui_buttons", "nil_instances", "script_bytecode", "drawing_create", "drawing_update",
  "drawing_remove", "drawing_list", "ws_connect", "ws_send", "ws_poll", "ws_close",
  "getconnections", "gc_scan", "search_gc", "heap_strings", "registry_find", "saveinstance_export", "saveinstance_export_chunk", "telemetry",
  "instance_set_properties", "instance_create", "instance_destroy",
  // compile: HANDLERS.compile in loader.lua (loadstring-gated soft verdict);
  // stale in-client loaders lack it until self-update and jobs error honestly.
  "compile",
  // Flow recorder + bookmarks (loader HANDLERS.flow_*/bookmark_*): flow_start
  // soft-fails without hookmetamethod/getnamecallmethod; bookmarks are pure Luau.
  "flow_start", "flow_events", "flow_stop",
  "bookmark_save", "bookmark_list", "bookmark_goto", "bookmark_delete",
  // ai-assistance Wave 1-3 loader handlers (job kind == tool name).
  "mouse_move", "mouse_button", "players_snapshot", "workspace_raycast",
  "function_info", "function_constants", "function_protos",
  "genv_get", "genv_set", "script_session_start", "script_session_stop",
  "script_session_list", "hook_inventory",
  // Dedicated loader handlers whose tools dispatch under a different name
  // (network_list/network_fire/script_grep/registry_table/connections_of/
  // upvalues), plus the two HANDLERS alias keys (loader.lua:
  // HANDLERS.executor_execute = HANDLERS.execute and
  // HANDLERS.get_upvalues = HANDLERS.upvalues) — both are real dispatchable
  // kinds, so job_start accepts them too.
  "network_list", "network_fire", "script_grep", "registry_table",
  "connections_of", "upvalues", "executor_execute", "get_upvalues",
  // Epic2 Audit-A loader handlers (job kind == tool name). file_read/
  // file_write/file_list are server-side VFS tools, NOT loader kinds.
  "http_request", "firesignal", "fireclickdetector", "fireproximityprompt",
  "firetouchinterest", "replicatesignal", "teleport_queue_write",
  "clipboard_read", "clipboard_write", "crypt_op", "getinstances",
  "getloadedmodules", "getrunnablescripts", "compareinstances", "identifyexecutor",
];
export const LOADER_JOB_KIND_SET = new Set(LOADER_JOB_KINDS);

/** Tags loader deserializeValue can rebuild (remote_fire / drawing). */
export const LOADER_DESERIALIZE_TAGS: string[] = [
  "Vector3", "Vector2", "CFrame", "Color3", "UDim2", "UDim", "Rect",
  "Enum", "EnumItem", "BrickColor", "Instance",
];
/** Tags loader decodePropertyValue rebuilds for instance property writes. */
export const LOADER_PROPERTY_TAGS: string[] = ["Vector3", "Vector2", "Color3", "UDim2", "UDim"];

type TaggedResult = { ok: boolean; value?: Record<string, unknown>; error?: string };

function isFiniteNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}
function numFields(rec: Record<string, unknown>, fields: string[], tag: string): TaggedResult {
  const out: Record<string, unknown> = { __type: tag };
  for (const f of fields) {
    const v = rec[f];
    if (!isFiniteNum(v)) return { ok: false, error: `${tag} tag requires finite number field "${f}"` };
    out[f] = v;
  }
  return { ok: true, value: out };
}

/** Validate + canonicalize one tagged value against an allowed-tag set. */
export function normalizeTaggedValue(v: unknown, allowedTags: ReadonlySet<string>): TaggedResult {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return { ok: false, error: "tagged value must be an object" };
  const rec = v as Record<string, unknown>;
  const tag = rec.__type;
  if (typeof tag !== "string" || tag.length === 0) return { ok: false, error: "tagged value requires a string __type" };
  if (!allowedTags.has(tag)) return { ok: false, error: `unsupported __type "${tag}" (allowed: ${[...allowedTags].join(", ")})` };
  switch (tag) {
    case "Vector3": return numFields(rec, ["x", "y", "z"], tag);
    case "Vector2": return numFields(rec, ["x", "y"], tag);
    case "Color3": return numFields(rec, ["r", "g", "b"], tag);
    case "UDim2": return numFields(rec, ["xScale", "xOffset", "yScale", "yOffset"], tag);
    case "UDim": return numFields(rec, ["scale", "offset"], tag);
    case "Rect": return numFields(rec, ["minX", "minY", "maxX", "maxY"], tag);
    case "CFrame": {
      if (Array.isArray(rec.components)) {
        const comps = rec.components as unknown[];
        if (comps.length < 12 || !comps.slice(0, 12).every(isFiniteNum)) return { ok: false, error: "CFrame tag components must be an array of >=12 finite numbers" };
        return { ok: true, value: { __type: "CFrame", components: comps.slice(0, 12) } };
      }
      return numFields(rec, ["x", "y", "z"], tag);
    }
    case "Enum": {
      const en = rec.enum; const item = rec.item ?? rec.name;
      if (typeof en !== "string" || en === "" || typeof item !== "string" || item === "") {
        return { ok: false, error: "Enum tag requires non-empty string fields enum and item (or name)" };
      }
      return { ok: true, value: { __type: "Enum", enum: en, item } };
    }
    case "EnumItem": {
      const name = rec.name; const value = rec.value;
      if ((typeof name !== "string" || name === "") && (typeof value !== "string" || value === "")) {
        return { ok: false, error: "EnumItem tag requires a non-empty string name or value" };
      }
      const out: Record<string, unknown> = { __type: "EnumItem" };
      if (typeof name === "string") out.name = name;
      if (typeof value === "string") out.value = value;
      return { ok: true, value: out };
    }
    case "BrickColor": {
      if (rec.number !== undefined) {
        return isFiniteNum(rec.number) ? { ok: true, value: { __type: "BrickColor", number: rec.number } } : { ok: false, error: "BrickColor tag number must be a finite number" };
      }
      if (rec.color !== undefined) {
        const inner = normalizeTaggedValue(rec.color, new Set(["Color3"]));
        if (!inner.ok || !inner.value) return { ok: false, error: `BrickColor tag color: ${inner.error ?? "invalid"}` };
        return { ok: true, value: { __type: "BrickColor", color: inner.value } };
      }
      return { ok: false, error: "BrickColor tag requires number or color" };
    }
    case "Instance": {
      const p = rec.path;
      if (typeof p !== "string" || p.trim() === "") return { ok: false, error: "Instance tag requires a non-empty string path" };
      return { ok: true, value: { __type: "Instance", path: p } };
    }
    default:
      return { ok: false, error: `unsupported __type "${tag}"` };
  }
}

const DRAWING_TAGS = new Set(LOADER_DESERIALIZE_TAGS);
const INSTANCE_PROP_TAGS = new Set(LOADER_PROPERTY_TAGS);

/** Normalize one drawing prop value: scalar passthrough, array sugar for
 *  From/To/Position/Size (Vector2 screen coords) + *Color, tagged passthrough;
 *  anything else is a typed error. Drawing coords are 2D: Vector3 inputs
 *  for From/To/Position/Size are flattened to Vector2{x,y} tools-side. */
const DRAWING_VEC2_KEYS = new Set(["From", "To", "Position", "Size"]);
export function normalizeDrawingPropValue(key: string, v: unknown): { ok: boolean; value?: unknown; error?: string } {
  if (typeof v === "string" || typeof v === "boolean") return { ok: true, value: v };
  if (isFiniteNum(v)) return { ok: true, value: v };
  if (Array.isArray(v)) {
    const isVec2 = DRAWING_VEC2_KEYS.has(key);
    const isColor = key === "Color" || key.endsWith("Color");
    if (!isVec2 && !isColor) return { ok: false, error: `prop "${key}": arrays are only accepted for From/To/Position/Size ([x,y] -> Vector2, [x,y,z] -> Vector2 dropping z) and Color/*Color ([r,g,b] -> Color3); use a canonical tagged shape` };
    if (isVec2) {
      if ((v.length !== 2 && v.length !== 3) || !v.every(isFiniteNum)) return { ok: false, error: `prop "${key}": array must be exactly 2 finite numbers ([x,y] -> Vector2) or 3 ([x,y,z] -> Vector2 dropping z)` };
      return { ok: true, value: { __type: "Vector2", x: v[0], y: v[1] } };
    }
    if (v.length !== 3 || !v.every(isFiniteNum)) return { ok: false, error: `prop "${key}": array must be exactly 3 finite numbers (Color3 r,g,b)` };
    return { ok: true, value: { __type: "Color3", r: v[0], g: v[1], b: v[2] } };
  }
  if (v !== null && typeof v === "object") {
    const t = normalizeTaggedValue(v, DRAWING_TAGS);
    if (!t.ok || !t.value) return { ok: false, error: `prop "${key}": ${t.error ?? "invalid tagged value"}` };
    // Drawing vectors are Vector2: flatten tagged Vector3 for From/To/Position/Size.
    if (DRAWING_VEC2_KEYS.has(key) && (t.value as { __type?: string }).__type === "Vector3") {
      const tv = t.value as unknown as { x: number; y: number };
      return { ok: true, value: { __type: "Vector2", x: tv.x, y: tv.y } };
    }
    return { ok: true, value: t.value };
  }
  return { ok: false, error: `prop "${key}": unsupported value (expected boolean/number/string, [x,y]/[r,g,b] array for From/To/Position/Size/Color, or canonical tagged shape)` };
}

/** Normalize a whole drawing props/properties map; typed error on any bad prop. */
export function normalizeDrawingProps(raw: unknown): { ok: boolean; props?: Record<string, unknown>; error?: string } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "props must be a plain object map" };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const n = normalizeDrawingPropValue(k, v);
    if (!n.ok) return { ok: false, error: n.error };
    out[k] = n.value;
  }
  return { ok: true, props: out };
}

/** Validate instance property values against loader decodePropertyValue tags. */
export function normalizeInstancePropertyValues(raw: unknown): { ok: boolean; props?: Record<string, unknown>; error?: string } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "properties must be a plain object map" };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string" || typeof v === "boolean" || isFiniteNum(v)) { out[k] = v; continue; }
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      const t = normalizeTaggedValue(v, INSTANCE_PROP_TAGS);
      if (!t.ok || !t.value) return { ok: false, error: `property "${k}": ${t.error ?? "invalid tagged value"}` };
      out[k] = t.value;
      continue;
    }
    return { ok: false, error: `property "${k}": unsupported value (expected scalar or tagged ${LOADER_PROPERTY_TAGS.join("/")}; arrays are not decoded by loader decodePropertyValue)` };
  }
  return { ok: true, props: out };
}

/** instance_find cursor: loader expects a stringified non-negative integer offset. */
export function normalizeCursorOffset(v: unknown): { ok: boolean; value?: string; error?: string } {
  if (typeof v === "number" && Number.isInteger(v) && v >= 0) return { ok: true, value: String(v) };
  if (typeof v === "string" && /^\d+$/.test(v)) return { ok: true, value: String(parseInt(v, 10)) };
  return { ok: false, error: "cursor must be a non-negative integer offset (number or numeric string)" };
}

/** Generic JSON diff -> list of {path,type,before?,after?}. */
export function diffJson(a: unknown, b: unknown, path = ""): Record<string, unknown>[] {
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  const aObj = a !== null && typeof a === "object";
  const bObj = b !== null && typeof b === "object";
  if (!aObj || !bObj || Array.isArray(a) !== Array.isArray(b)) {
    return [{ path: path || "$", type: "changed", before: a, after: b }];
  }
  const out: Record<string, unknown>[] = [];
  if (Array.isArray(a) && Array.isArray(b)) {
    const n = Math.max(a.length, b.length);
    for (let i = 0; i < n; i++) {
      const p = `${path}[${i}]`;
      if (i >= a.length) out.push({ path: p, type: "added", after: b[i] });
      else if (i >= b.length) out.push({ path: p, type: "removed", before: a[i] });
      else out.push(...diffJson(a[i], b[i], p));
    }
    return out;
  }
  const ao = a as Record<string, unknown>; const bo = b as Record<string, unknown>;
  for (const k of new Set([...Object.keys(ao), ...Object.keys(bo)])) {
    const p = path ? `${path}.${k}` : k;
    if (!(k in ao)) out.push({ path: p, type: "added", after: bo[k] });
    else if (!(k in bo)) out.push({ path: p, type: "removed", before: ao[k] });
    else out.push(...diffJson(ao[k], bo[k], p));
  }
  return out;
}

// diffJson paths are positional (`children[0].children[890].Name`).
// Resolve them against the snapshot tree(s) so every change can also carry a
// named instance path (sibling `Name` values substituted for array indices).
function parseSnapshotPathTokens(p: string): Array<{ prop?: string; idx?: number }> {
  const out: Array<{ prop?: string; idx?: number }> = [];
  const re = /([^.[\]]+)|\[(\d+)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(p)) !== null) {
    if (m[1] !== undefined) out.push({ prop: m[1] });
    else out.push({ idx: Number(m[2]) });
  }
  return out;
}
function snapshotNodeLabel(node: unknown): string | null {
  if (node === null || typeof node !== "object" || Array.isArray(node)) return null;
  const rec = node as Record<string, unknown>;
  const n = rec.name ?? rec.Name;
  return typeof n === "string" && n.length > 0 ? n : null;
}
function snapshotChildrenOf(node: unknown): unknown[] | null {
  if (Array.isArray(node)) return node;
  if (node !== null && typeof node === "object") {
    const c = (node as Record<string, unknown>).children;
    if (Array.isArray(c)) return c;
  }
  return null;
}
function walkSnapshotPath(root: unknown, tokens: Array<{ prop?: string; idx?: number }>): string | null {
  if (root === null || typeof root !== "object") return null;
  let cur: unknown = root;
  let out = snapshotNodeLabel(root) ?? "root";
  let sawName = snapshotNodeLabel(root) !== null;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.prop !== undefined) {
      if (cur === null || typeof cur !== "object") return sawName ? out : null;
      if (t.prop === "children" && tokens[i + 1]?.idx !== undefined) {
        const kids = snapshotChildrenOf(cur);
        if (!kids) return sawName ? out : null;
        cur = kids;
        continue;
      }
      if (Array.isArray(cur)) return sawName ? out : null;
      const rec = cur as Record<string, unknown>;
      if (!(t.prop in rec)) return sawName ? out : null;
      cur = rec[t.prop];
      out += `.${t.prop}`;
    } else if (t.idx !== undefined) {
      const arr = snapshotChildrenOf(cur);
      if (!arr || t.idx < 0 || t.idx >= arr.length) return sawName ? out : null;
      const child = arr[t.idx];
      cur = child;
      const nm = snapshotNodeLabel(child);
      if (nm) { out += `.${nm}`; sawName = true; } else out += `[${t.idx}]`;
    }
  }
  return out !== "root" ? out : null;
}
function resolveSnapshotInstancePath(snapshotA: unknown, snapshotB: unknown, change: Record<string, unknown>): string | null {
  const raw = typeof change.path === "string" ? change.path : "";
  const tokens = parseSnapshotPathTokens(raw);
  if (tokens.length === 0) return null;
  const order = change.type === "added" ? [snapshotB, snapshotA] : change.type === "removed" ? [snapshotA, snapshotB] : [snapshotA, snapshotB];
  for (const root of order) {
    const resolved = walkSnapshotPath(root, tokens);
    if (resolved) return resolved;
  }
  return null;
}

// game_dump summary/projection helpers. Every helper is bounded and
// reports original sizes so trimming is never silent.
function dumpBytesOf(v: unknown): number {
  try { return (JSON.stringify(v) ?? "").length; } catch { return 0; }
}
function dumpShrinkGeneric(v: unknown): unknown {
  if (Array.isArray(v)) return { count: v.length, summaryOnly: true };
  if (v !== null && typeof v === "object") {
    const rec = v as Record<string, unknown>;
    const kept: Record<string, unknown> = {};
    let numericEntries = 0;
    let dropped = 0;
    for (const [k, val] of Object.entries(rec)) {
      if (val === null || typeof val === "boolean") { kept[k] = val; continue; }
      if (typeof val === "number") {
        if (numericEntries < 40) { kept[k] = val; numericEntries += 1; } else dropped += 1;
        continue;
      }
      if (typeof val === "string") {
        kept[k] = val.length <= 200 ? val : `${val.slice(0, 200)}… (${val.length} chars)`;
        continue;
      }
      if (Array.isArray(val)) { kept[k] = { count: val.length }; continue; }
      if (val !== null && typeof val === "object") { kept[k] = { chars: dumpBytesOf(val) }; continue; }
      dropped += 1;
    }
    return { ...kept, summaryOnly: true, originalChars: dumpBytesOf(v), ...(dropped > 0 ? { omittedKeys: dropped } : {}) };
  }
  if (typeof v === "string" && v.length > 2000) return `${v.slice(0, 200)}… (${v.length} chars)`;
  return v;
}
// executor_execute result shaping: the loader serializes returned strings
// up to 20M chars, so one execute result can flood the MCP response
// (~5M tokens). Conservative tools-side bound: individual strings over
// the cap are cut with an honest marker, keys named logs/error pass
// through untouched at any depth (logs-array semantics and error paths
// stay verbatim), and under-cap bodies are returned unchanged.
const EXECUTE_RESULT_STRING_CAP = 200_000;
function boundExecuteResultStrings(v: unknown, state: { truncated: boolean; originalChars: number }): unknown {
  if (typeof v === "string") {
    if (v.length > EXECUTE_RESULT_STRING_CAP) {
      state.truncated = true;
      state.originalChars = Math.max(state.originalChars, v.length);
      return `${v.slice(0, EXECUTE_RESULT_STRING_CAP)}…[truncated by executor_execute: original ${v.length} chars]`;
    }
    return v;
  }
  if (Array.isArray(v)) return v.map((x) => boundExecuteResultStrings(x, state));
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = k === "logs" || k === "error" ? val : boundExecuteResultStrings(val, state);
    }
    return out;
  }
  return v;
}
function dumpShrinkRemotes(v: unknown): unknown {
  if (v !== null && typeof v === "object" && !Array.isArray(v)) {
    const r = v as Record<string, unknown>;
    if (Array.isArray(r.remotes)) {
      return {
        count: r.remotes.length,
        totalCount: typeof r.total === "number" ? r.total : typeof r.totalCount === "number" ? r.totalCount : r.remotes.length,
        truncated: r.truncated === true,
        summaryOnly: true,
      };
    }
    if (Array.isArray(r.value)) {
      return { count: r.value.length, totalCount: typeof r.totalCount === "number" ? r.totalCount : r.value.length, truncated: r.truncated === true, summaryOnly: true };
    }
  }
  return dumpShrinkGeneric(v);
}
function dumpShrinkHarvest(v: unknown): unknown {
  if (v !== null && typeof v === "object" && !Array.isArray(v)) {
    const h = v as Record<string, unknown>;
    return {
      listed: h.listed, attempted: h.attempted, ok: h.ok, failed: h.failed,
      scripts: Array.isArray(h.scripts) ? { count: h.scripts.length } : h.scripts,
      summaryOnly: true,
    };
  }
  return dumpShrinkGeneric(v);
}
function dumpShrinkProfileReport(v: unknown): unknown {
  if (v !== null && typeof v === "object" && !Array.isArray(v)) {
    const r = v as Record<string, unknown>;
    return {
      placeId: r.placeId,
      markdownChars: typeof r.markdown === "string" ? r.markdown.length : 0,
      truncated: r.truncated,
      sectionsCount: r.sections !== undefined ? dumpBytesOf(r.sections) : 0,
      errors: Array.isArray(r.errors) ? r.errors.length : r.errors,
      profileChars: r.profile !== undefined ? dumpBytesOf(r.profile) : 0,
      summaryOnly: true,
    };
  }
  return dumpShrinkGeneric(v);
}
function dumpShrinkSection(key: string, v: unknown): unknown {
  if (key === "remotes") return dumpShrinkRemotes(v);
  if (key === "harvest") return dumpShrinkHarvest(v);
  if (key === "profileReport" || key === "profile") return dumpShrinkProfileReport(v);
  return dumpShrinkGeneric(v);
}

interface Note { placeId: string; gameName?: string; note: string; updatedAt: string }
const NOTES_FILE = resolve(process.cwd(), "game-notes.json");

function loadNotes(): Map<string, Note> {
  const m = new Map<string, Note>();
  try {
    if (existsSync(NOTES_FILE)) {
      const parsed = JSON.parse(readFileSync(NOTES_FILE, "utf8")) as Record<string, Note>;
      for (const [k, v] of Object.entries(parsed)) if (v && typeof v === "object") m.set(k, v);
    }
  } catch { /* best-effort persistence */ }
  return m;
}
function persistNotes(notes: Map<string, Note>): void {
  try { writeFileSync(NOTES_FILE, JSON.stringify(Object.fromEntries(notes), null, 2)); } catch { /* best-effort */ }
}

const REQUIRED: Record<string, string[]> = {
  executor_compile: ["loadstring"],
  screenshot: ["screenshot", "takescreenshot", "takesscreenshot"],
  script_decompile: ["decompile", "getscriptbytecode"],
  script_beautify: ["decompile", "getscriptbytecode"],
  script_outline: ["decompile", "getscriptbytecode"],
  script_analyze: ["decompile", "getscriptbytecode"],
  bytecode_constants: ["getscriptbytecode"],
  bytecode_disasm: ["getscriptbytecode"],
  script_grep: ["getscriptbytecode"],
  remote_spy_start: ["hookmetamethod", "hookfunction"],
  remote_spy_stop: ["hookmetamethod", "hookfunction"],
  remote_events: ["hookmetamethod", "hookfunction"],
  click: ["VirtualInputManager", "keypress", "mouse1press", "mouse1click", "mousemoveabs", "sendevent"],
  key_press: ["VirtualInputManager", "keypress", "keyclick", "sendevent"],
  type_text: ["VirtualInputManager", "keypress", "keyclick", "sendevent"],
  drawing_create: ["Drawing.new"],
  drawing_update: ["Drawing.new"],
  drawing_remove: ["Drawing.new"],
  drawing_list: ["Drawing.new"],
  ws_connect: ["WebSocket.connect", "WebSocket.new"],
  ws_send: ["WebSocket.connect", "WebSocket.new"],
  ws_poll: ["WebSocket.connect", "WebSocket.new"],
  ws_close: ["WebSocket.connect", "WebSocket.new"],
  getconnections: ["getconnections"],
  connections_of: ["getconnections"],
  upvalues: ["getupvalues", "debug.getupvalues"],
  registry_table: ["getreg"],
  search_gc: ["getgc", "filtergc"],
  heap_strings: ["getgc"],
  registry_find: ["getreg"],
  saveinstance_export: [],
  telemetry: ["getfps", "getping", "gcinfo", "getmemoryusage"],
  // Round2 loader jobs: gated names verbatim from roblox/loader.lua
  // round2GatedFn calls. signal_extras extras are optional in the loader
  // (structured skipped reasons) and status_pill is pure Luau, so both
  // gate only on "a scan exists" (empty required), like other
  // connection-gated client jobs.
  fpscap_get: ["getfpscap"],
  fpscap_set: ["setfpscap"],
  thread_identity_get: ["getthreadidentity"],
  thread_identity_set: ["setthreadidentity"],
  actors_list: ["getactors"],
  metatable_inspect: ["getrawmetatable"],
  hidden_props: ["gethiddenproperty"],
  signal_extras: [],
  teleport_queue_read: ["getteleportqueue", "queue_on_teleport"],
  teleport_queue_clear: ["clearteleportqueue", "clear_teleport_queue"],
  script_provenance: ["getcallingscript", "getscriptfromthread"],
  status_pill: [],
  ui_text: [],
  // Flow recorder / bookmarks: ungated like status_pill (empty required);
  // the loader soft-fails honestly when hooks/HRP are unavailable.
  flow_recorder: [],
  bookmark: [],
  // ai-assistance tools: gates verbatim from each loader handler's internal
  // capability check (nil_instances -> getnilinstances, gethui_tree's default
  // root -> gethui, genv_* -> getgenv, session start -> loadstring exactly
  // like executor_compile, function_* -> the debug.* inspector it calls).
  // stop/list need no loadstring in the loader, so they stay usable
  // scan-exists.
  // players_snapshot/workspace_raycast/hook_inventory/module_dump/modules_list/
  // gui_buttons/script_session_stop/script_session_list need only the
  // DataModel and stay ungated (no entry here, like instance_tree).
  nil_instances: ["getnilinstances"],
  gethui_tree: ["gethui"],
  function_info: ["debug.getinfo", "getinfo"],
  function_constants: ["debug.getconstants", "debug.getconstant"],
  function_protos: ["debug.getprotos"],
  genv_get: ["getgenv"],
  genv_set: ["getgenv"],
  script_session_start: ["loadstring"],
  mouse_move: ["VirtualInputManager", "mousemoveabs", "mousemoverel"],
  mouse_button: ["VirtualInputManager", "mouse1press", "mouse2press", "mouse1click", "mouse2click"],
  // Epic2 Audit-A tools: gates mirror TOOL_REQUIREMENTS capabilities (the
  // loader handlers' own checks). The loader additionally falls back for
  // a few (http_request: syn.http_request + bridge polyfill; getinstances
  // family/compareinstances: descendant/identity walks) — the scan gate
  // above stays the dispatch gate, so those fallbacks are reachable only
  // once the gated name is scanned.
  http_request: ["request", "http_request", "syn.request"],
  firesignal: ["firesignal"],
  fireclickdetector: ["fireclickdetector"],
  fireproximityprompt: ["fireproximityprompt"],
  firetouchinterest: ["firetouchinterest"],
  replicatesignal: ["replicatesignal"],
  teleport_queue_write: ["queue_on_teleport"],
  clipboard_write: ["setclipboard"],
  clipboard_read: ["getclipboard", "setclipboard"],
  crypt_op: ["crypt.encrypt", "crypt.decrypt", "crypt.hash", "crypt.base64encode", "lz4compress"],
  getinstances: ["getinstances"],
  getloadedmodules: ["getloadedmodules"],
  getrunnablescripts: ["getrunnablescripts"],
  compareinstances: ["compareinstances"],
  identifyexecutor: ["identifyexecutor"],
};

type BridgeLike = {
  clientStatus?: () => { clientKey?: string | null; clients?: unknown[] };
  listClients?: () => unknown[];
  getCapabilities?: () => CapabilityReport | null;
  getCapabilitiesFor?: (key: string) => CapabilityReport | null;
  setClientEventHandler?: (h: ((evt: BridgeClientEvent) => void) | null) => void;
  port?: number;
};

const DYN_DEBUG = !!process.env.ROBLOX_MCP_DEBUG;
function dynDbg(...args: unknown[]): void { if (DYN_DEBUG) console.error("[dynamic-tools]", ...args); }

function bridgeClientsOf(bridge: BridgeLike): EnablementContext["clients"] {
  try {
    if (typeof bridge.listClients === "function") return (bridge.listClients() ?? []) as EnablementContext["clients"];
  } catch { /* fall through */ }
  try { return (bridge.clientStatus?.().clients ?? []) as EnablementContext["clients"]; } catch { return []; }
}

function bridgeStatusKey(bridge: BridgeLike): string | null {
  try { const k = bridge.clientStatus?.().clientKey; return typeof k === "string" && k.length > 0 ? k : null; } catch { return null; }
}

function resolveClientKey(bridge: BridgeLike, input?: string): string | null {
  const clients = bridgeClientsOf(bridge) ?? [];
  if (input) {
    if (clients.some((c) => c.clientKey === input)) return input;
    const base = clients.filter((c) => {
      const ck = typeof c.clientKey === "string" ? c.clientKey : "";
      return (ck.split("#")[0] || ck) === input || c.baseClientKey === input;
    });
    if (base.length === 1 && typeof base[0]?.clientKey === "string") return base[0].clientKey as string;
    return input;
  }
  const active = clients.find((c) => c.active === true) ?? clients.find((c) => c.selected === true);
  if (active && typeof active.clientKey === "string") return active.clientKey;
  return bridgeStatusKey(bridge);
}

function bridgeCapabilitiesFor(bridge: BridgeLike, key: string | null, capsMap?: Map<string, CapabilityReport>): CapabilityReport | null {
  if (key && capsMap?.has(key)) return capsMap.get(key) ?? null;
  if (key && typeof bridge.getCapabilitiesFor === "function") {
    try { const r = bridge.getCapabilitiesFor(key); if (r) return r; } catch { /* fall through */ }
  }
  let global: CapabilityReport | null = null;
  try { global = typeof bridge.getCapabilities === "function" ? bridge.getCapabilities() : null; } catch { global = null; }
  if (!global) return key ? (capsMap?.get(key) ?? null) : null;
  if (!key) return global;
  const statusKey = bridgeStatusKey(bridge);
  const clients = bridgeClientsOf(bridge) ?? [];
  if (statusKey === key || clients.length <= 1 || clients.some((c) => c.clientKey === key && clients.length === 1)) return global;
  // Global report is the legacy single-report slot: only trust it for the
  // status/authoritative key, never union it onto a secondary client.
  if (statusKey && statusKey === key) return global;
  if (!clients.length) return global;
  return null;
}

function enablementContextForBridge(
  bridge: BridgeLike,
  opts: { platform: string; capabilitiesByClient?: Map<string, CapabilityReport>; probeResultsByClient?: Map<string, ProbeReport>; authoritativeKey?: string | null; dynamicTools?: boolean },
): EnablementContext {
  const clients = bridgeClientsOf(bridge);
  const authoritativeKey = opts.authoritativeKey !== undefined ? opts.authoritativeKey : resolveClientKey(bridge);
  const capsByClient: Record<string, CapabilityReportLike> = {};
  if (opts.capabilitiesByClient) for (const [k, v] of opts.capabilitiesByClient) capsByClient[k] = v;
  if (authoritativeKey) capsByClient[authoritativeKey] = bridgeCapabilitiesFor(bridge, authoritativeKey, opts.capabilitiesByClient);
  return {
    platform: opts.platform,
    clients,
    authoritativeKey,
    capabilitiesByClient: capsByClient,
    probeResultsByClient: opts.probeResultsByClient,
    dynamicTools: opts.dynamicTools ?? dynamicToolsEnabled(),
  };
}

export interface DynamicWiring {
  applyNow: () => EnablementResult & { changed: string[] };
  scheduleApply: () => void;
  dispose: () => void;
  probeReports: Map<string, ProbeReport>;
  capabilitiesByClient: Map<string, CapabilityReport>;
}

/**
 * Server wiring: initial pessimistic apply (no client => gated tools off),
 * capability events trigger a presence-tier probe run then apply, client
 * connects trigger apply (tools stay off until scan+probes land). Rapid
 * events coalesce on a 25ms debounce. Safe pre-connect: SDK list_changed
 * no-ops until a transport is attached.
 */
export function installDynamicToolWiring(opts: {
  server: McpServer;
  bridge: Bridge;
  handles: Map<string, RegisteredToolHandle>;
  probeRunner?: { runForClient(clientKey: string, scanVersion: string, o?: { deep?: boolean; force?: boolean }): Promise<ProbeReport> };
  probeReports?: Map<string, ProbeReport>;
  capabilitiesByClient?: Map<string, CapabilityReport>;
  platform?: string;
  dynamicTools?: boolean;
  debounceMs?: number;
}): DynamicWiring {
  const bridge = opts.bridge as unknown as BridgeLike & { port?: number };
  const platform = opts.platform ?? process.platform;
  const probeReports = opts.probeReports ?? new Map<string, ProbeReport>();
  const capabilitiesByClient = opts.capabilitiesByClient ?? new Map<string, CapabilityReport>();
  const runner = opts.probeRunner ?? new ProbeRunner({ bridge: opts.bridge, bridgeUrl: `http://127.0.0.1:${opts.bridge.port ?? 8787}` });
  const debounceMs = opts.debounceMs ?? 25;
  let timer: NodeJS.Timeout | null = null;
  let disposed = false;
  const dynamicTools = () => opts.dynamicTools ?? dynamicToolsEnabled();

  function applyNow(): EnablementResult & { changed: string[] } {
    const ctx = enablementContextForBridge(bridge, { platform, capabilitiesByClient, probeResultsByClient: probeReports, dynamicTools: dynamicTools() });
    const ev = computeEnabled(ctx);
    const res = applyEnablement(opts.handles, ev.tools, { server: opts.server, dynamicTools: ev.dynamicTools });
    if (res.changed.length > 0) dynDbg("tools changed", res.changed.join(","), "authoritative=", ev.authoritativeKey);
    return { ...ev, changed: res.changed };
  }
  function scheduleApply(): void {
    if (disposed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; try { applyNow(); } catch (e) { dynDbg("apply failed", e instanceof Error ? e.message : String(e)); } }, debounceMs);
    if (typeof timer.unref === "function") timer.unref();
  }
  async function probeThenApply(key: string | null, scanVersion?: string): Promise<void> {
    const target = key ? resolveClientKey(bridge, key) ?? key : resolveClientKey(bridge);
    if (target) {
      try {
        const caps = bridgeCapabilitiesFor(bridge, target, capabilitiesByClient);
        const sv = scanVersion ?? (caps ? computeScanVersion(caps) : "unscanned");
        const report = await runner.runForClient(target, sv, {});
        probeReports.set(target, report);
      } catch (e) { dynDbg("probe run failed", target, e instanceof Error ? e.message : String(e)); }
    }
    try { applyNow(); } catch (e) { dynDbg("apply after probes failed", e instanceof Error ? e.message : String(e)); }
  }
  const handler = (evt: BridgeClientEvent): void => {
    try {
      if (evt.type === "capabilities") {
        const key = evt.clientKey || resolveClientKey(bridge) || "";
        if (evt.capabilities) {
          if (key) capabilitiesByClient.set(key, evt.capabilities);
          else { try { bridgeCapabilitiesFor(bridge, null, capabilitiesByClient); } catch { /* ignore */ } }
        }
        void probeThenApply(key || null, evt.scanVersion);
      } else if (evt.type === "client-connected") {
        if (evt.clientKey && evt.capabilities) capabilitiesByClient.set(evt.clientKey, evt.capabilities);
        scheduleApply();
      }
    } catch (e) { dynDbg("client event handler failed", e instanceof Error ? e.message : String(e)); }
  };
  try { bridge.setClientEventHandler?.(handler); } catch { /* fake bridges may lack the setter */ }
  try { applyNow(); } catch { /* initial apply must never block startup */ }
  return {
    applyNow, scheduleApply, probeReports, capabilitiesByClient,
    dispose(): void {
      disposed = true;
      if (timer) { clearTimeout(timer); timer = null; }
      try { bridge.setClientEventHandler?.(null); } catch { /* ignore */ }
    },
  };
}

export function registerTools(server: McpServer, bridge: Bridge, deps: RegisterToolsDeps = {}): Map<string, RegisteredToolHandle> {
  const notes = loadNotes();
  const snapshots = new Map<string, unknown>();
  const snapshotOrder: string[] = [];

  // --- Host/web dependency resolution (additive; defaults are real modules) ---
  const platform = deps.platform ?? deps.host?.platform ?? process.platform;
  const defaultWeb = createRobloxWebClient();
  const hostList = deps.host?.listRoblox ?? (async () => hostListRoblox());
  const hostFocusFn = deps.host?.focus ?? (async (t: FocusTarget) => hostFocus(t));
  const hostRestartFn = deps.host?.restart ?? (async (pid: number, opts?: { waitMs?: number; force?: boolean }) => hostRestart(pid, opts ?? {}));
  const hostCloseFn = deps.host?.closeRoblox ?? (async (pid: number, opts?: { waitMs?: number }) => hostCloseRobloxDefault(pid, opts ?? {}));
  const undoLedger: UndoLedger = deps.undoLedger ?? new UndoLedger();
  const resolveJoin = deps.resolveJoinInput ?? defaultResolveJoinInput;
  const hostLaunch = deps.host?.launchUri ?? (async (uri: string) => hostLaunchUri(uri));
  const hostClickFn = deps.host?.sendClick ?? (async (a: { x: number; y: number; button?: "left" | "right" | "middle"; pid?: number; hwnd?: number }) => hostSendClick(a));
  const hostKeyFn = deps.host?.sendKey ?? (async (a: { key?: string; vk?: number; pid?: number; hwnd?: number }) => hostSendKey(a));
  const hostTypeFn = deps.host?.sendType ?? (async (a: { text: string; pid?: number; hwnd?: number }) => hostSendType(a));
  const hostCapture = deps.host?.captureWindow ?? (async (hwnd: number, opts?: { maxWidth?: number }) => hostCaptureWindow(hwnd, opts ?? {}));
  const webPlaceInfo = deps.web?.placeInfo ?? (async (placeId: number) => defaultWeb.placeInfo(placeId));
  const webServersPage = deps.web?.serversPage ?? (async (placeId: number, opts?: { sortOrder?: "Asc" | "Desc"; limit?: number; cursor?: string | null }) => defaultWeb.serversPage(placeId, opts));
  const webServers = deps.web?.servers ?? (async (placeId: number, opts?: { sortOrder?: "Asc" | "Desc"; limit?: number; cursor?: string | null }) => defaultWeb.servers(placeId, opts));
  const webSearch = deps.web?.searchGames ?? (async (keyword: string, opts?: { limit?: number }) => defaultWeb.searchGames(keyword, opts));
  const webPick = deps.web?.pickServer ?? (async (placeId: number, opts?: { prefer?: PickPreference; limit?: number; sortOrder?: "Asc" | "Desc" }) => defaultWeb.pickServer(placeId, opts));
  const webGetCharts = deps.web?.getCharts ?? (async (opts?: { sort?: string; sortId?: string; limit?: number }) => defaultWeb.getCharts(opts ?? {}));
  const webAssetInfo = deps.web?.assetInfo ?? (async (assetId: number) => defaultWeb.assetInfo(assetId));
  const hostVideo = deps.host?.captureVideo ?? (async (opts: { pid?: number; hwnd?: number; durationMs?: number; fps?: number; maxFrames?: number; maxWidth?: number }) => hostCaptureVideo(opts));
  const buildLink = deps.buildDeepLink ?? defaultBuildDeepLink;

  // --- Script library + result cache (server DI; defaults created here for test compat) ---
  const library: ScriptLibraryLike = deps.library ?? new ScriptLibrary({
    bridge: bridge as never,
    ...(deps.libraryStoreDir !== undefined ? { storeDir: deps.libraryStoreDir } : {}),
  });
  const cache: ResultCache<unknown> = deps.cache ?? new ResultCache<unknown>();
  const profileStore: GameProfileStoreLike = deps.gameProfileStore ?? deps.profileStore ?? new GameProfileStore(
    deps.profileStoreDir !== undefined ? { dir: deps.profileStoreDir } : undefined,
  );
  const shadowStore: RemoteShadowStoreLike =
    deps.remoteShadowStore ?? deps.shadowStore ?? (new RemoteShadowStore() as unknown as RemoteShadowStoreLike);

  /** Recent shadow events (oldest-first from query; caller slices for "recent"). Never throws. */
  function shadowQueryAll(): unknown[] {
    try {
      const out = shadowStore.query({ limit: 10000 });
      return Array.isArray(out) ? out : [];
    } catch { return []; }
  }
  /** Max store seq across `events` (0 when none/unknown). */
  function shadowMaxSeq(events: unknown[]): number {
    let max = 0;
    for (const e of events) {
      const s = shadowSeqOf(e);
      if (s !== undefined && s > max) max = s;
    }
    return max;
  }

  // --- FIX-8 wiring DI: watcher engine + async job registry wrap the bridge
  // submitJob; corpus lives on a VirtualFS (.roblox-mcp/corpus default, built
  // explicitly in server.ts); saveinstance exports land in a VFS exports/. ---
  const bridgeSubmitter = {
    submitJob: (kind: string, payload: unknown, opts?: { clientKey?: string; timeoutMs?: number }) =>
      bridge.submitJob(kind, payload, opts ?? ({} as { clientKey?: string; timeoutMs?: number })),
  };
  const watcherEngine: WatcherEngineLike =
    deps.watcherEngine ?? (new WatcherEngine({ bridge: bridgeSubmitter as never }) as unknown as WatcherEngineLike);
  const jobRegistry: JobRegistryLike =
    deps.jobRegistry ?? (new JobRegistry({ bridge: bridgeSubmitter as never }) as unknown as JobRegistryLike);
  const corpus: ScriptCorpusLike =
    deps.corpus ?? deps.scriptCorpus ??
    (new ScriptCorpus({ vfs: new VirtualFS(deps.corpusStoreDir ?? join(anchoredStateDir(), "corpus")) }) as unknown as ScriptCorpusLike);
  const exportsVfs: WriteVfsLike =
    deps.exportsVfs ?? deps.saveinstanceVfs ?? new VirtualFS(deps.exportsStoreDir ?? anchoredStateDir());
  const locateSaveinstance = deps.locateSaveinstance ?? locateSaveinstanceExport;
  const retrieveSaveinstance = deps.retrieveSaveinstance ?? retrieveSaveinstanceExport;
  const extractSaveinstanceBytecode = deps.extractSaveinstanceBytecode ?? extractSaveinstanceBytecodeDefault;

  /** R4: persist the export record at exports/<exportId>.json (best-effort, reported when it fails). */
  async function persistSaveinstanceExportRecord(exportId: string, record: Record<string, unknown>): Promise<{ recordPath: string } | { error: string }> {
    const recordPath = `exports/${exportId}.json`;
    const body = JSON.stringify(record);
    try {
      if (typeof exportsVfs.writefile === "function") {
        await exportsVfs.writefile(recordPath, body);
        return { recordPath };
      }
      if (typeof exportsVfs.writeBuffer === "function") {
        await exportsVfs.writeBuffer(recordPath, Buffer.from(body, "utf8"));
        return { recordPath };
      }
      return { error: "exports VFS has no write surface for the export record" };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }
  /** Read an export record written by persistSaveinstanceExportRecord (null when absent/unreadable). */
  async function readSaveinstanceExportRecord(exportId: string): Promise<Record<string, unknown> | null> {
    const read = (exportsVfs as unknown as { readfile?: (p: string) => Promise<string> }).readfile;
    if (typeof read !== "function") return null;
    try {
      const raw = await read.call(exportsVfs, `exports/${exportId}.json`);
      const parsed = JSON.parse(raw) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch { /* missing or corrupt record: treat as absent */ }
    return null;
  }
  function codedErrorResult(e: unknown): ToolResult {
    const msg = e instanceof Error ? e.message : String(e);
    const code = (e as { code?: unknown } | null)?.code;
    const route = routeCodeOf(e);
    if (route) return textResult({ ok: false, error: msg, code: route }, true);
    return typeof code === "string" && code.length > 0 ? textResult({ ok: false, error: msg, code }, true) : errResult(msg);
  }

  // --- Dynamic tool registry (probe-driven enable/disable) ---
  const handles = new Map<string, RegisteredToolHandle>();
  const probeReports: Map<string, ProbeReport> = deps.probeReports ?? new Map<string, ProbeReport>();
  const capabilitiesByClient: Map<string, CapabilityReport> = deps.capabilitiesByClient ?? new Map<string, CapabilityReport>();
  const bridgeLike = bridge as unknown as BridgeLike;
  const toolDescriptions = new Map<string, string>();
  const toolParams = new Map<string, string[]>();
  const rateLimiter = new ClientRateLimiter();
  function summarizeToolResult(result: ToolResult): { ok: boolean; code: string | null } {
    let ok = result.isError !== true;
    let code: string | null = null;
    try {
      const first = result.content[0];
      if (first && first.type === "text") {
        const parsed = JSON.parse(first.text) as unknown;
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          const r = parsed as Record<string, unknown>;
          if (typeof r.ok === "boolean") ok = r.ok;
          if (typeof r.code === "string" && r.code.length > 0) code = r.code;
        }
      }
    } catch { /* non-JSON result: keep isError-derived ok */ }
    if (result.isError === true) ok = false;
    return { ok, code };
  }
 // Outward-boundary finalizer: wraps game-derived `value` strings
 // and adds per-call tier metadata/warnings . Internal handlers keep
  // raw values; only the MCP caller sees envelopes.
  function finalizeToolResult(name: string, tier: ConfirmationTier, publisher: string, result: ToolResult): ToolResult {
    try {
      if (!Array.isArray(result.content) || result.content.length !== 1) return result;
      const first = result.content[0];
      if (!first || first.type !== "text") return result;
      const parsed = JSON.parse(first.text) as unknown;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return result;
      let body = parsed as Record<string, unknown>;
      let changed = false;
      if (TOOL_REQUIREMENTS[name]?.kind === "client-job" && "value" in body) {
        const wrapped = wrapGameResultBody(body, publisher);
        if (wrapped !== body) { body = wrapped; changed = true; }
      }
      if (tier !== "read-only" && body.confirmationTier === undefined) {
        const extraWarnings = confirmationWarnings(tier, name);
        const existingWarnings = Array.isArray(body.warnings) ? body.warnings : [];
        body = {
          ...body,
          confirmationTier: tier,
          ...(extraWarnings.length > 0 ? { warnings: [...existingWarnings, ...extraWarnings] } : {}),
        };
        changed = true;
      }
      return changed ? textResult(body, result.isError === true) : result;
    } catch {
      return result;
    }
  }
  function regTool<C, H>(name: string, cfg: C, handler: H): RegisteredToolHandle {
    const desc = (cfg as { description?: unknown } | null)?.description;
    if (typeof desc === "string") toolDescriptions.set(name, desc);
    // Param names for tool_search hits: inputSchema keys. Only a genuine
    // ZodObject schema is unwrapped via .shape (zod markers present, the
    // schema itself non-plain, and .shape a plain object): a plain-literal
    // schema may legitimately declare a `shape` parameter (instance_tree,
    // game_profile), whose schema keys (def/type/unwrap) are not params.
    const rawSchema = (cfg as { inputSchema?: unknown } | null)?.inputSchema;
    const isPlainObj = (v: unknown): v is Record<string, unknown> => {
      if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
      const proto = Object.getPrototypeOf(v) as unknown;
      return proto === Object.prototype || proto === null;
    };
    const zodMarked = rawSchema !== null && typeof rawSchema === "object" && ("_zod" in rawSchema || "_def" in rawSchema);
    const unwrapped = zodMarked && !isPlainObj(rawSchema) && "shape" in rawSchema
      ? (rawSchema as { shape?: unknown }).shape
      : undefined;
    const shape: unknown = unwrapped !== undefined && isPlainObj(unwrapped) ? unwrapped : rawSchema;
    toolParams.set(name, isPlainObj(shape) ? Object.keys(shape) : []);
    const toolTier = tierForTool(name);
    const wrappedHandler = async (...callArgs: unknown[]): Promise<ToolResult> => {
      const startedAt = Date.now();
      const rawArgs: Args = callArgs[0] !== null && typeof callArgs[0] === "object" && !Array.isArray(callArgs[0])
        ? { ...(callArgs[0] as Args) }
        : {};
      const auditClientKey = effectiveClientKey(rawArgs);
      const finish = (out: ToolResult, forced?: { ok: boolean; code: string | null }): ToolResult => {
        const summary = forced ?? summarizeToolResult(out);
        try {
          void recordAudit({
            tool: name,
            clientKey: auditClientKey,
            tier: toolTier,
            ok: summary.ok,
            code: summary.code,
            elapsedMs: Date.now() - startedAt,
            ...hashArgs(rawArgs),
          });
        } catch { /* audit is best-effort and must never fail a tool call */ }
        return out;
      };

      // 1. Per-clientKey token-bucket rate limiting (never dispatches on deny).
      if (RATE_LIMITED_TOOLS.has(name)) {
        const decision = rateLimiter.check(auditClientKey, name);
        if (!decision.allowed) {
          const refusal = textResult({
            ok: false,
            error: `${name} rate limited for client ${auditClientKey}; retry in ${decision.retryAfterMs ?? 1000}ms`,
            code: "rate_limited",
            retryAfterMs: decision.retryAfterMs ?? 1000,
            clientKey: auditClientKey,
            tool: name,
            limit: decision.limit,
          }, true);
          return finish(refusal, { ok: false, code: "rate_limited" });
        }
      }

      // 2. Confirmation gate for destructive / conditional-destructive tools.
      const legacyConfirmed = name === "autoexec_install" && rawArgs.confirmed === true;
      const explicitlyConfirmed = rawArgs.confirm === true || legacyConfirmed;
      const staticDestructive = requiresStaticConfirmation(name);
      const conditionalDestructive = !staticDestructive && requiresConditionalConfirmation(name, rawArgs);
      if ((staticDestructive || conditionalDestructive) && !explicitlyConfirmed) {
        const extra = conditionalDestructive
          ? name === "registry_table"
            ? " (invoke:true / action:\"call\" executes game functions)"
            : name === "flow_recorder"
              ? " (replay with execute:true runs generated code in the client)"
              : undefined
          : undefined;
        const message = name === "autoexec_install"
          ? "autoexec_install requires confirm:true (or confirmed:true) before dispatch: installing makes the loader run on every inject"
          : confirmationRefusalMessage(name, extra);
        const refusal = textResult({
          ok: false,
          error: message,
          code: "confirmation_required",
          tool: name,
          tier: "destructive",
          requires: ["confirm"],
        }, true);
        return finish(refusal, { ok: false, code: "confirmation_required" });
      }

      // Normalize args before the handler: strip the control flag so loader
      // payloads stay unchanged; autoexec_install keeps the legacy confirmed
      // flag, and executor_execute inspects confirm for warn-mode preflight.
      let handlerArgs: Args = rawArgs;
      if ((Object.prototype.hasOwnProperty.call(rawArgs, "confirm") && name !== "executor_execute") || name === "autoexec_install") {
        const { confirm: confirmFlag, ...rest } = rawArgs;
        handlerArgs = name === "autoexec_install" && confirmFlag === true ? { ...rest, confirmed: true } : rest;
      }
      const handlerCallArgs = callArgs.length > 0 ? [handlerArgs, ...callArgs.slice(1)] : [handlerArgs];
      try {
        const rawResult = await (handler as unknown as (...xs: unknown[]) => ToolResult | Promise<ToolResult>)(...handlerCallArgs);
 // decorate with the per-call tier (what actually ran), not the
        // tool's worst-case tier; audit above keeps the canonical toolTier.
        const callTier = tierForCall(name, rawArgs);
        const decorated = finalizeToolResult(name, callTier, auditClientKey, rawResult);
        return finish(decorated);
      } catch (e) {
        void recordAudit({
          tool: name,
          clientKey: auditClientKey,
          tier: toolTier,
          ok: false,
          code: "exception",
          elapsedMs: Date.now() - startedAt,
          ...hashArgs(rawArgs),
        });
        throw e;
      }
    };
    const raw = (server.registerTool as unknown as (n: string, c: unknown, h: unknown) => RegisteredToolHandle | undefined)(name, cfg, wrappedHandler);
    const handle: RegisteredToolHandle = raw && typeof raw === "object" && typeof raw.enable === "function"
      ? raw
      : { enabled: true, enable() { this.enabled = true; }, disable() { this.enabled = false; } };
    handles.set(name, handle);
    return handle;
  }
  function currentEnablement(authoritativeKey?: string | null): EnablementResult {
    return computeEnabled(enablementContextForBridge(bridgeLike, {
      platform,
      capabilitiesByClient,
      probeResultsByClient: probeReports,
      dynamicTools: deps.dynamicTools ?? dynamicToolsEnabled(),
      ...(authoritativeKey !== undefined ? { authoritativeKey } : {}),
    }));
  }
  function applyCurrentEnablement(): { changed: string[]; ev: EnablementResult } {
    const ev = currentEnablement();
    const res = applyEnablement(handles, ev.tools, { server, dynamicTools: ev.dynamicTools });
    return { changed: res.changed, ev };
  }
  function toolsStatusPayload(): Record<string, unknown> {
    const applied = applyCurrentEnablement();
    const ev = applied.ev;
    const probes: Record<string, unknown> = {};
    const decompileQuality: Record<string, unknown> = {};
    for (const [k, r] of probeReports) {
      probes[k] = {
        ranAt: r.ranAt, scanVersion: r.scanVersion, summary: r.summary,
        results: Object.fromEntries(r.probes.map((p) => [p.name, p.status])),
      };
      const dq = r.probes.find((p) => p.name === "probe.decompile_quality");
      if (dq) decompileQuality[k] = { status: dq.status, ...(dq.detail ? { detail: dq.detail } : {}) };
    }
    return {
      ok: true,
      dynamicTools: ev.dynamicTools,
      authoritativeKey: ev.authoritativeKey,
      clients: bridgeClientsOf(bridgeLike) ?? [],
      tools: ev.tools.map((t) => ({ name: t.name, enabled: handles.get(t.name)?.enabled ?? t.enabled, reasons: t.reasons })),
      probes,
      ...(Object.keys(decompileQuality).length > 0 ? { decompileQuality } : {}),
      enabledCount: ev.tools.filter((t) => (handles.get(t.name)?.enabled ?? t.enabled)).length,
      disabledCount: ev.tools.filter((t) => !(handles.get(t.name)?.enabled ?? t.enabled)).length,
    };
  }

  const ROUTE_CODES = ["unknown_client", "client_ambiguous", "client_offline", "alias_in_use", "invalid_alias"];
  function routeCodeOf(e: unknown): string | undefined {
    const code = (e as { code?: unknown } | null)?.code;
    if (typeof code === "string" && ROUTE_CODES.includes(code)) return code;
    const msg = e instanceof Error ? e.message : String(e);
    const m = msg.match(/^(unknown_client|client_ambiguous|client_offline|alias_in_use|invalid_alias)\b/);
    return m ? m[1] : undefined;
  }
  function routeErrorResult(e: unknown): ToolResult {
    const msg = e instanceof Error ? e.message : String(e);
    const code = routeCodeOf(e);
    return code ? textResult({ ok: false, error: msg, code }, true) : errResult(msg);
  }
  function libraryErrorResult(e: unknown): ToolResult {
    const msg = e instanceof Error ? e.message : String(e);
    const code = (e as { code?: unknown } | null)?.code;
    const route = routeCodeOf(e);
    if (route) return textResult({ ok: false, error: msg, code: route }, true);
    return typeof code === "string" && code.length > 0
      ? textResult({ ok: false, error: msg, code }, true)
      : errResult(msg);
  }
  function clientOf(a: Args): string | undefined {
    return typeof a.client === "string" && a.client.length > 0 ? a.client : undefined;
  }
  function effectiveClientKey(a: Args): string {
    const explicit = clientOf(a);
    if (explicit) return explicit;
    try {
      const k = bridge.clientStatus().clientKey;
      if (typeof k === "string" && k.length > 0) return k;
    } catch { /* fall through */ }
    return "default";
  }
  async function submitTargeted(kind: string, payload: unknown, timeoutMs: number, client?: string): Promise<{ ok: boolean; value?: unknown; error?: string; logs?: unknown }> {
    if (client !== undefined) return bridge.submitJob(kind, payload, { clientKey: client, timeoutMs });
    return bridge.submitJob(kind, payload, timeoutMs);
  }
  // Shared snapshot capture used by snapshot_take and executor_execute{diff:true}.
  // Mirrors the snapshot_take handler mechanics (scan gate, result-cache keyed on
  // request args, server-side snapshots map + order). respectCache:false always
  // dispatches a fresh snapshot_take job (needed for a post-execute snapshot,
  // which must not be served the pre-execute cached tree).
  async function captureSnapshot(snapArgs: Args, timeoutMs: number, client: string | undefined, opts: { respectCache: boolean }): Promise<{ ok: boolean; id?: string; value?: unknown; error?: string; cacheHit?: boolean }> {
    const g = gate([], bridge.getCapabilities());
    if (!g.ok) return { ok: false, error: g.message ?? "no scan available for snapshot" };
    const key = cacheKeyFor("snapshot", effectiveClientKey(snapArgs), {
      root: snapArgs.root ?? null, path: snapArgs.path ?? null,
      maxDepth: snapArgs.maxDepth ?? null, maxChildren: snapArgs.maxChildren ?? null,
      depth: snapArgs.depth ?? null, maxNodes: snapArgs.maxNodes ?? null,
      withProps: snapArgs.withProps ?? null,
    }, scanVersionOfClient(snapArgs));
    if (opts.respectCache) {
      const hit = cache.get(key) as { value?: unknown } | undefined;
      if (hit !== undefined) {
        const id = `snap_${Date.now()}_${randomUUID().slice(0, 8)}`;
        snapshots.set(id, hit.value ?? null);
        snapshotOrder.push(id);
        return { ok: true, id, value: hit.value ?? null, cacheHit: true };
      }
    }
    try {
      const result = await submitTargeted("snapshot_take", stripTimeout(snapArgs), timeoutMs, client);
      if (!result.ok) return { ok: false, error: result.error ?? "snapshot failed" };
      cache.set(key, { value: result.value ?? null }, { ttlMs: SNAPSHOT_CACHE_TTL_MS });
      const id = `snap_${Date.now()}_${randomUUID().slice(0, 8)}`;
      snapshots.set(id, result.value ?? null);
      snapshotOrder.push(id);
      return { ok: true, id, value: result.value ?? null };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }
  // Rollback revert for executor_execute{rollback:true}: diffJson changes are
  // {path,type:"added"|"changed"|"removed",before?,after?} with JSON paths
  // (e.g. children[0].properties.Label). Added instance nodes are destroyed
  // deepest-first (only strictly under the snapshot root path, cap 100);
  // changed scalar props (string/number/boolean before-values) are restored
  // via instance_set_properties grouped by instance. Continue-on-error.
  function parseJsonPathSegs(p: string): Array<string | number> {
    const segs: Array<string | number> = [];
    const re = /([^.[\]]+)|\[(\d+)\]/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(p)) !== null) {
      if (m[2] !== undefined) segs.push(Number(m[2]));
      else if (m[1] !== undefined && m[1] !== "$") segs.push(m[1]);
    }
    return segs;
  }
  function nodeAtSegs(root: unknown, segs: Array<string | number>): unknown {
    let cur: unknown = root;
    for (const seg of segs) {
      if (cur === null || typeof cur !== "object") return undefined;
      cur = (cur as Record<string, unknown>)[String(seg)];
    }
    return cur;
  }
  function snapshotRootPathOf(value: unknown): string {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const rec = value as Record<string, unknown>;
      if (typeof rec.path === "string" && rec.path.length > 0) return rec.path;
      if (typeof rec.name === "string" && rec.name.length > 0) return rec.name;
    }
    return "game";
  }
  function instancePathAtSegs(root: unknown, segs: Array<string | number>): string | undefined {
    let inst = snapshotRootPathOf(root);
    let cur: unknown = root;
    for (const seg of segs) {
      if (cur === null || typeof cur !== "object") return inst;
      const next: unknown = (cur as Record<string, unknown>)[String(seg)];
      if (typeof seg === "string") {
        if (seg === "children" || seg === "properties") { cur = next; continue; }
        if (next !== null && typeof next === "object" && !Array.isArray(next)) {
          const nr = next as Record<string, unknown>;
          if (typeof nr.path === "string" && nr.path.length > 0) inst = nr.path;
          else if (typeof nr.name === "string" && nr.name.length > 0) inst = `${inst}.${nr.name}`;
        }
        cur = next;
      } else {
        if (next !== null && typeof next === "object" && !Array.isArray(next)) {
          const nr = next as Record<string, unknown>;
          if (typeof nr.path === "string" && nr.path.length > 0) inst = nr.path;
          else if (typeof nr.name === "string" && nr.name.length > 0) inst = `${inst}.${nr.name}`;
        }
        cur = next;
      }
    }
    return inst;
  }
  async function runRollbackRevert(args: { beforeValue: unknown; afterValue: unknown; changes: Array<Record<string, unknown>>; timeoutMs: number; client: string | undefined }): Promise<{ reverted: { destroyed: number; restored: number; skipped: number }; errors: string[] }> {
    const errors: string[] = [];
    let destroyed = 0; let restored = 0; let skipped = 0;
    const rootPath = snapshotRootPathOf(args.beforeValue);
    const underRoot = (p: string): boolean => p === rootPath || p.startsWith(`${rootPath}.`);
    const added: Array<{ path: string; depth: number }> = [];
    const seenAdded = new Set<string>();
    const restoreByPath = new Map<string, Record<string, unknown>>();
    for (const change of args.changes) {
      const type = typeof change.type === "string" ? change.type : "";
      const rawPath = typeof change.path === "string" ? change.path : "";
      const segs = parseJsonPathSegs(rawPath);
      if (type === "added") {
        const node = nodeAtSegs(args.afterValue, segs);
        const rec = (node !== null && typeof node === "object" && !Array.isArray(node)) ? node as Record<string, unknown> : null;
        const isNode = rec !== null && (typeof rec.path === "string" || typeof rec.name === "string" || typeof rec.class === "string" || typeof rec.className === "string");
        const inst = isNode ? (typeof rec!.path === "string" && rec!.path.length > 0 ? rec!.path as string : instancePathAtSegs(args.afterValue, segs)) : undefined;
        if (!inst || inst === rootPath || !underRoot(inst) || seenAdded.has(inst)) { skipped++; continue; }
        seenAdded.add(inst);
        added.push({ path: inst, depth: inst.split(".").length });
        continue;
      }
      if (type === "changed") {
        const before = change.before;
        if (!(typeof before === "string" || typeof before === "number" || typeof before === "boolean")) { skipped++; continue; }
        let prop: string | undefined;
        let parentSegs: Array<string | number>;
        if (typeof change.property === "string" && change.property.length > 0) {
          prop = change.property;
          const atFull = nodeAtSegs(args.afterValue, segs);
          const fullRec = (atFull !== null && typeof atFull === "object" && !Array.isArray(atFull)) ? atFull as Record<string, unknown> : null;
          // Explicit property + path pointing at the instance node itself.
          parentSegs = fullRec !== null && (typeof fullRec.name === "string" || typeof fullRec.path === "string") ? segs : segs.slice(0, -1);
        } else {
          const last = segs[segs.length - 1];
          if (typeof last !== "string") { skipped++; continue; }
          prop = last;
          parentSegs = segs.slice(0, -1);
        }
        const inst = instancePathAtSegs(args.afterValue, parentSegs) ?? instancePathAtSegs(args.beforeValue, parentSegs);
        if (!inst || !underRoot(inst)) { skipped++; continue; }
        const props = restoreByPath.get(inst) ?? {};
        props[prop] = before;
        restoreByPath.set(inst, props);
        continue;
      }
      skipped++;
    }
    added.sort((a, b) => b.depth - a.depth || b.path.length - a.path.length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const toDestroy = added.slice(0, 100);
    skipped += Math.max(0, added.length - toDestroy.length);
    for (const item of toDestroy) {
      try {
        const r = await submitTargeted("instance_destroy", { path: item.path }, args.timeoutMs, args.client);
        if (!r.ok) errors.push(`destroy ${item.path}: ${r.error ?? "job failed"}`);
        else destroyed++;
      } catch (e) {
        errors.push(`destroy ${item.path}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    for (const [inst, props] of restoreByPath) {
      try {
        const r = await submitTargeted("instance_set_properties", { path: inst, properties: props }, args.timeoutMs, args.client);
        if (!r.ok) errors.push(`restore ${inst}: ${r.error ?? "job failed"}`);
        else restored += Object.keys(props).length;
      } catch (e) {
        errors.push(`restore ${inst}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return { reverted: { destroyed, restored, skipped }, errors };
  }
  // Decode a script_bytecode job value into bytes (same shapes as
  // bytecode_constants/bytecode_disasm handlers).
  function bytecodeBufferFrom(value: unknown): Buffer | null {
    const rec = (value !== null && typeof value === "object" && !Array.isArray(value)) ? value as Record<string, unknown> : null;
    if (rec && Array.isArray(rec.chunks)) return Buffer.concat(rec.chunks.map((c) => Buffer.from(String(c), "latin1")));
    if (rec && typeof (rec.bytecodeBase64 ?? rec.base64) === "string") return Buffer.from(String(rec.bytecodeBase64 ?? rec.base64), "base64");
    if (rec && typeof rec.bytecode === "string") return Buffer.from(rec.bytecode, "latin1");
    if (typeof value === "string") return Buffer.from(value, "latin1");
    if (rec && Array.isArray(rec.bytes)) return Buffer.from(rec.bytes.map((b) => Number(b) & 0xff));
    return null;
  }
  function scannedPresentHas(name: string): boolean {
    try {
      const caps = bridge.getCapabilities();
      const present = (caps as unknown as { present?: Record<string, unknown> } | null)?.present ?? {};
      const key = Object.keys(present).find((k) => k.toLowerCase() === name.toLowerCase());
      if (!key) return false;
      const v = present[key];
      return v !== "nil" && v !== "undefined" && v !== "" && v !== null && v !== undefined && v !== false;
    } catch { return false; }
  }
  // Load corpus sources for graph/brief building. Returns [] when the corpus
  // seam (list/get) is unavailable or empty.
  async function loadCorpusScripts(placeId?: string, limit?: number): Promise<Array<{ path: string; source: string }>> {
    const listFn = (corpus as unknown as { list?: unknown }).list;
    const getFn = (corpus as unknown as { get?: unknown }).get;
    if (typeof listFn !== "function" || typeof getFn !== "function") return [];
    let entries: unknown;
    try {
      entries = placeId !== undefined ? await (listFn as (p?: string) => Promise<unknown>).call(corpus, placeId) : await (listFn as () => Promise<unknown>).call(corpus);
    } catch { return []; }
    if (!Array.isArray(entries)) return [];
    const cap = typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 500;
    const out: Array<{ path: string; source: string }> = [];
    for (const raw of entries as Array<Record<string, unknown>>) {
      if (out.length >= cap) break;
      if (raw === null || typeof raw !== "object") continue;
      const pid = typeof raw.placeId === "string" ? raw.placeId : placeId;
      const p = typeof raw.path === "string" ? raw.path : "";
      if (!pid || !p) continue;
      try {
        const source = await (getFn as (placeId: string, path: string) => Promise<unknown>).call(corpus, pid, p);
        if (typeof source === "string" && source.length > 0) out.push({ path: p, source });
      } catch { /* skip unreadable entry */ }
    }
    return out;
  }
  function scanVersionOfClient(a: Args): string {
    try {
      const eff = effectiveClientKey(a);
      const caps = capabilitiesByClient.get(eff) ?? bridge.getCapabilities();
      return caps ? computeScanVersion(caps) : "unscanned";
    } catch { return "unscanned"; }
  }
  // Broadcast (round3): settled per-client results via bridge.submitJobMulti.
  // Only reached when broadcast:true is explicitly passed; absent/false keeps
  // the targeted path byte-identical.
  async function dispatchMulti(kind: string, payload: unknown, timeoutMs: number): Promise<ToolResult> {
    const multi = (bridge as unknown as { submitJobMulti?: (k: string, p: unknown, o?: { timeoutMs?: number }) => Promise<Array<{ key: string; ok: boolean; result?: { ok?: boolean; value?: unknown; error?: string; logs?: unknown }; error?: string; code?: string }>> }).submitJobMulti;
    if (typeof multi !== "function") {
      return textResult({ ok: false, error: "broadcast unavailable: bridge does not implement submitJobMulti", code: "broadcast_unsupported", broadcast: true, results: [] }, true);
    }
    try {
      const settled = await multi.call(bridge, kind, payload, { timeoutMs });
      const results = (Array.isArray(settled) ? settled : []).map((r) => {
        const rawResultValue = (r.result !== null && typeof r.result === "object")
          ? (r.result as { value?: unknown }).value ?? null
          : null;
        const resultValue = wrapGameValue(rawResultValue, typeof r.key === "string" && r.key.length > 0 ? r.key : "default", "game");
        return {
          key: r.key,
          clientKey: r.key,
          ok: r.ok === true,
          ...((r.result !== null && typeof r.result === "object") ? {
            value: resultValue,
            ...((r.result as { logs?: unknown }).logs ? { logs: (r.result as { logs?: unknown }).logs } : {}),
            ...((r.result as { error?: unknown }).error ? { error: (r.result as { error?: unknown }).error } : {}),
          } : {}),
          ...(r.error ? { error: r.error } : {}),
          ...(r.code ? { code: r.code } : {}),
        };
      });
      const ok = results.length > 0 && results.every((r) => r.ok);
      return textResult({ ok, broadcast: true, kind, count: results.length, results }, !ok);
    } catch (e) { return routeErrorResult(e); }
  }
  function clearTreeSnapshotCache(): void {
    try { cache.clear(); } catch { /* cache is best-effort invalidation */ }
  }

  function hostErrorResult(e: unknown): ToolResult {
    if (isHostError(e) || e instanceof HostError) {
      const he = e as HostError & { details?: unknown };
      const details = he.details !== null && typeof he.details === "object" && !Array.isArray(he.details)
        ? he.details as Record<string, unknown> : null;
 // the win32 foreground gate reports `code:"NOT_FOREGROUND"` plus the
      // foreground/window echo in `details`. Surface it as a typed refusal with
      // ok:false and the echo, never as a generic error or ok:true.
      if (details && details.code === "NOT_FOREGROUND") {
        return textResult({
          ...details,
          ok: false,
          error: he.message,
          code: "NOT_FOREGROUND",
          ...(he.code !== "NOT_FOREGROUND" ? { hostCode: he.code } : {}),
          foreground: false,
          sent: 0,
          expected: 0,
          deliveryVerified: false,
        }, true);
      }
      return textResult({
        ok: false, error: he.message, code: he.code,
        ...(details ? { details } : {}),
      }, true);
    }
    return errResult(e instanceof Error ? e.message : String(e));
  }
  function win32Blocked(): ToolResult | null {
    if (platform === "win32") return null;
    return textResult({ ok: false, error: `host tools require win32 (Windows); current platform is ${platform}`, code: "UNSUPPORTED_PLATFORM", platform }, true);
  }
  async function hostCall(fn: () => Promise<unknown>): Promise<ToolResult> {
    const blocked = win32Blocked();
    if (blocked) return blocked;
    try {
      const value = await fn();
      const obj = value !== null && typeof value === "object" && !Array.isArray(value)
        ? value as Record<string, unknown> : null;
      return textResult(obj ? { ok: true, ...obj } : { ok: true, value });
    } catch (e) { return hostErrorResult(e); }
  }
  function spreadValue(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown> : { value };
  }

  async function dispatch(kind: string, payload: Args, opts: { gated?: boolean; required?: string[]; timeoutMs?: number; toolName?: string; client?: string } = {}): Promise<ToolResult> {
    if (opts.gated) {
      const g = gate(opts.required ?? REQUIRED[opts.toolName ?? ""] ?? [], bridge.getCapabilities(), {
        toolName: opts.toolName,
        clientKey: bridge.clientStatus().clientKey,
      });
      if (!g.ok) return textResult({ ok: false, error: g.message ?? "capability gate blocked dispatch", code: "capability_gate_blocked" }, true);
    }
    const timeoutMs = opts.timeoutMs ?? (typeof payload.timeoutMs === "number" ? payload.timeoutMs : 30_000);
    try {
      const result = await submitTargeted(kind, payload, timeoutMs, opts.client);
      if (!result.ok) return textResult({ ok: false, error: result.error ?? "job failed", value: result.value, logs: result.logs }, true);
 // game-value wrapping happens once at the outward boundary (the
      // regTool wrapper) so handlers that post-process dispatch results (flow
      // replay, decompile, snapshot diff) still see raw values.
      const successBody = { ok: true, value: result.value ?? null, ...(result.logs ? { logs: result.logs } : {}) };
      return textResult(successBody);
    } catch (e) {
      return routeErrorResult(e);
    }
  }
  // Raw-args job helper: extracts `client` for routing and strips timeoutMs/client from the loader payload.
  const jobTool = (kind: string, toolName: string, raw: Args, timeoutMs?: number) =>
    dispatch(kind, stripTimeout(raw), { gated: true, toolName, required: REQUIRED[toolName] ?? [], timeoutMs, client: clientOf(raw) });

  // Loader list handlers return {remotes|scripts,total,truncated}; unwrap to
  // the historical bare-array `value` plus additive totalCount/truncated
  // mirrors so truncation is never silent. Older loaders return a bare
  // array: pass through unchanged.
  const unwrapListResult = (
    result: ToolResult,
    key: "remotes" | "scripts" | "network" | "matches",
    proj?: { fields?: string[]; summaryOnly?: boolean; maxChars?: number },
  ): ToolResult => {
    try {
      const first = result.content[0];
      if (!first || first.type !== "text") return result;
      const body = JSON.parse(first.text) as Record<string, unknown>;
      const v = body.value;
      const hasProj = proj === undefined
        ? false
        : proj.summaryOnly === true || (Array.isArray(proj.fields) && proj.fields.length > 0) || typeof proj.maxChars === "number";
      // Older loaders return a bare array. Pass it through untouched unless a
      // tools-side projection was requested.
      const addUnknownFields = (out: Record<string, unknown>, unknownFields: string[]): void => {
        out.unknownFields = unknownFields;
        const prior = Array.isArray(out.caveats) ? (out.caveats as unknown[]) : [];
        out.caveats = [...prior, `unknown field(s) ignored: ${unknownFields.join(", ")}`];
      };
      if (Array.isArray(v)) {
        if (!hasProj) return result;
        const out: Record<string, unknown> = { ...body };
        const p = applyListProjection({ items: v }, proj);
        out.value = p.value;
        out.totalCount = p.totalCount;
        out.truncated = p.truncated;
        if (p.unknownFields !== undefined) addUnknownFields(out, p.unknownFields);
        return textResult(out, result.isError === true);
      }
      if (v === null || typeof v !== "object") return result;
      const rec = v as Record<string, unknown>;
      const arr = rec[key];
      if (!Array.isArray(arr)) return result;
      const out: Record<string, unknown> = { ...body, value: arr };
      if (typeof rec.total === "number") out.totalCount = rec.total;
      else if (typeof rec.totalCount === "number") out.totalCount = rec.totalCount;
      if (typeof rec.truncated === "boolean") out.truncated = rec.truncated;
      if (typeof rec.scriptsScanned === "number") out.scriptsScanned = rec.scriptsScanned;
      if (Array.isArray(rec.caveats)) out.caveats = rec.caveats;
      // Preserve loader view-specific extras (MB-39 network-module view etc.)
      // so unwrapping the array does not collapse remote_list/network_list into
      // an identical body.
      for (const k of ["view", "note", "byClass", "blankedResolved", "filter"] as const) {
        if (rec[k] !== undefined) out[k] = rec[k];
      }
      // Wish 4 live integration: the loader's paging envelope lived on the
      // object that gets unwrapped into a bare array above, so it was dropped
      // (hasMore/nextOffset/cursor unreachable by callers). Mirror it at the
      // top level; these are loader-owned control values, never enveloped.
      for (const k of ["offset", "pageSize", "hasMore", "nextOffset", "cursor", "pagingNote"] as const) {
        if (rec[k] !== undefined) out[k] = rec[k];
      }
      if (hasProj) {
        const p = applyListProjection({
          items: arr,
          ...(typeof out.totalCount === "number" ? { total: out.totalCount as number } : {}),
          ...(typeof out.truncated === "boolean" ? { truncated: out.truncated as boolean } : {}),
        }, proj);
        out.value = p.value;
        out.totalCount = p.totalCount;
        out.truncated = p.truncated;
        if (p.unknownFields !== undefined) addUnknownFields(out, p.unknownFields);
      }
      return textResult(out, result.isError === true);
    } catch { return result; }
  };

  // Loader control/paging fields live inside `value` for object-shaped job
  // results. finalizeToolResult deep-envelopes every string leaf in `value`
 // , which turned cursors/snapshot ids into envelope objects that
  // callers could not feed back into input validation (live integration bug).
  // Mirror the loader-owned control fields to the top level (pre-wrap, so
  // they stay plain strings/numbers/booleans); `value` keeps its payload.
  const liftControlFields = (result: ToolResult, keys: readonly string[]): ToolResult => {
    try {
      const first = result.content[0];
      if (!first || first.type !== "text") return result;
      const body = JSON.parse(first.text) as Record<string, unknown>;
      const rec = body.value !== null && typeof body.value === "object" && !Array.isArray(body.value)
        ? body.value as Record<string, unknown> : null;
      if (!rec) return result;
      const out: Record<string, unknown> = { ...body };
      let changed = false;
      for (const k of keys) {
        if (rec[k] !== undefined && out[k] === undefined) { out[k] = rec[k]; changed = true; }
      }
      return changed ? textResult(out, result.isError === true) : result;
    } catch { return result; }
  };
  const INSTANCE_FIND_CONTROL_FIELDS = [
    "cursor", "nextCursor", "totalMatches", "totalSeen", "limit", "snapshotId",
    "cached", "cacheAgeMs", "cacheTtlMs", "cacheCap", "refresh", "truncated",
    "scanTruncated", "matchCapReached", "snapshotAt", "cursorNote",
  ] as const;

  // Projection args are tools-side only: never leak into the loader payload.
  const stripProjection = (a: Args): Args => {
    const { fields: _f, summaryOnly: _s, maxChars: _m, ...rest } = a;
    return rest;
  };
  const projOf = (a: Args): { fields?: string[]; summaryOnly?: boolean; maxChars?: number } => ({
    ...(Array.isArray(a.fields) ? { fields: (a.fields as unknown[]).filter((f): f is string => typeof f === "string") } : {}),
    ...(a.summaryOnly === true ? { summaryOnly: true } : {}),
    ...(typeof a.maxChars === "number" ? { maxChars: a.maxChars } : {}),
  });

  const num = z.number().optional();
  const str = z.string().optional();

  regTool("executor_capabilities", {
    description: "Dispatch a scan job to the Roblox loader, cache the CapabilityReport, and return the present/missing matrix.",
    inputSchema: { timeoutMs: num, client: str },
  }, async (args: Args) => {
    const timeoutMs = typeof args.timeoutMs === "number" ? args.timeoutMs : 30_000;
    const client = clientOf(args);
    try {
      const result = await submitTargeted("scan", {}, timeoutMs, client);
      if (!result.ok) return textResult({ ok: false, error: result.error ?? "scan failed", value: result.value }, true);
      const report = bridge.setCapabilities(normalizeCapabilityReport(result.value));
      // normalizeCapabilityReport wraps unknowns; if bridge already set from result, prefer defined shape
      const cached = bridge.getCapabilities() ?? report;
      // Autoexec: after a successful scan, ingest this client into the library
      // (onClientScan) and drain autoRun scripts (runAutoexecFor). The library
      // env gate handles the disabled case (skipped:"autorun_disabled").
      let autoexec: Record<string, unknown> = { clientKey: null, skipped: "no_client", results: [], count: 0 };
      try {
        let eff: string | null = client ?? null;
        if (!eff) { try { eff = bridge.clientStatus().clientKey ?? null; } catch { eff = null; } }
        if (eff && library && typeof library.onClientScan === "function") {
          const scan = await library.onClientScan(eff);
          const runRes = typeof library.runAutoexecFor === "function" ? await library.runAutoexecFor(eff) : null;
          let results: Array<Record<string, unknown>> = (runRes?.results ?? []) as Array<Record<string, unknown>>;
          // Real ScriptLibrary: onClientScan drains the queue, so runAutoexecFor
          // then sees nothing. Execute the drained scan jobs here instead.
          if (results.length === 0 && scan.jobs.length > 0 && typeof library.autoexecEnabled === "boolean" && !runRes?.skipped) {
            for (const job of scan.jobs) {
              try {
                const r = await bridge.submitJob("execute", { code: job.code }, { clientKey: eff, timeoutMs });
                results.push({ name: job.name, clientKey: eff, ok: !!r.ok, ...(r.value !== undefined ? { value: r.value } : {}), ...(r.error !== undefined ? { error: r.error } : {}) });
              } catch (je) {
                const code = routeCodeOf(je);
                results.push({ name: job.name, clientKey: eff, ok: false, error: je instanceof Error ? je.message : String(je), ...(code ? { code } : {}) });
              }
            }
          }
          const skipped = scan.skipped ?? runRes?.skipped;
          autoexec = {
            clientKey: eff,
            ...(skipped ? { skipped } : {}),
            delivered: typeof scan.delivered === "number" ? scan.delivered : scan.jobs.length,
            results,
            count: results.length,
          };
        }
      } catch (ae) {
        autoexec = { clientKey: client ?? null, error: ae instanceof Error ? ae.message : String(ae), results: [], count: 0 };
      }
      // Friction fix: a successful scan now awaits probe completion (bounded
      // 20s) via the shared probe runner's coalescing runForClient path
      // (mirroring executor_selftest: probeReports.set + re-apply enablement),
      // so gated tools are correctly listed immediately after the first caps
      // call instead of only after a later selftest. Cache/coalescing in the
      // runner keeps repeat scans fast. Dynamic-tools-off skips entirely.
      // Timeout/failure never fails the scan: return it + probesPending:true.
      let probesPending = false;
      let probesSummary: ProbeReport["summary"] | undefined;
      const dynamicOn = deps.dynamicTools ?? dynamicToolsEnabled();
      const runner = deps.probeRunner ?? null;
      if (dynamicOn && runner) {
        const target = client ?? resolveClientKey(bridgeLike, client);
        const runFn = typeof runner.runForClient === "function"
          ? runner.runForClient.bind(runner)
          : typeof runner.run === "function" ? runner.run.bind(runner) : null;
        if (target && runFn) {
          const boundMs = typeof deps.capsProbeAwaitMs === "number" && Number.isFinite(deps.capsProbeAwaitMs) && deps.capsProbeAwaitMs > 0
            ? Math.floor(deps.capsProbeAwaitMs) : 20_000;
          try {
            const capsForVersion = bridgeCapabilitiesFor(bridgeLike, target, capabilitiesByClient) ?? cached;
            const scanVersion = computeScanVersion(capsForVersion);
            const probePromise = Promise.resolve(runFn(target, scanVersion, {}));
            probePromise.catch(() => undefined); // race loser must not reject unhandled
            let timer: ReturnType<typeof setTimeout> | undefined;
            const outcome = await Promise.race([
              probePromise.then((report) => ({ timedOut: false as const, report })),
              new Promise<{ timedOut: true }>((res) => { timer = setTimeout(() => res({ timedOut: true }), boundMs); }),
            ]);
            if (timer !== undefined) clearTimeout(timer);
            if (outcome.timedOut) {
              probesPending = true;
            } else {
              probeReports.set(target, outcome.report);
              try { applyCurrentEnablement(); } catch { /* enablement re-apply is best-effort */ }
              probesSummary = outcome.report.summary;
            }
          } catch {
            probesPending = true;
          }
        }
      }
      return textResult({ ok: true, executor: cached.executor, scannedAt: cached.scannedAt, present: cached.present, missing: cached.missing, presentCount: Object.keys(cached.present).length, autoexec, autoexecResults: autoexec.results, ...(probesPending ? { probesPending: true } : {}), ...(probesSummary ? { probesSummary } : {}) });
    } catch (e) { return routeErrorResult(e); }
  });

  regTool("executor_execute", {
    description: "Execute Lua via loader in connected client. preflight_ warn(def)|block|off scans destructive patterns (game:Destroy, os.exit, remote loadstring/HttpGet, service :Remove(), mass Destroy/Remove, Kick/Ban, Shutdown): block→preflight_blocked pre-dispatch; warn hits need confirm:true, add preflightWarnings. diff:true→diff from pre/post snapshots (fail→diff:{error}, result kept). rollback:true→snapshots/diff then revert (added destroyed deepest-first; scalar props restored; even on error): rollback:{reverted:{destroyed,restored,skipped},errors,diff:{changeCount,beforeId,afterId}} (fail→rollback:{error}). elapsedMs always; errorHint{category,hint} on matched error. enrich:true→memoryDeltaKb via gcinfo() pre/post if scanned (fail→omit+enrichNote). apiWarnings only if non-empty. Strings >200000 chars truncated (valueTruncated/valueTruncatedOriginalChars); logs/error untouched.",
    inputSchema: { code: z.string(), timeoutMs: num, client: str, broadcast: z.boolean().optional(), preflight_: z.enum(["warn", "block", "off"]).optional(), preflight: z.enum(["warn", "block", "off"]).optional(), diff: z.boolean().optional(), enrich: z.boolean().optional(), rollback: z.boolean().optional(), confirm: z.boolean().optional() },
  }, async (args: Args) => {
    const mode = (typeof args.preflight_ === "string" ? args.preflight_ : typeof args.preflight === "string" ? args.preflight : "warn") as "warn" | "block" | "off";
    const hits = mode === "off" ? [] : preflightScan(typeof args.code === "string" ? args.code : "");
    if (mode === "block" && hits.length > 0) {
      return textResult({ ok: false, error: `preflight blocked executor_execute: destructive pattern(s) matched: ${hits.join(", ")}`, code: "preflight_blocked", patterns: hits, preflightWarnings: hits }, true);
    }
    if (mode === "warn" && hits.length > 0 && args.confirm !== true && args.confirmed !== true) {
      return textResult({
        ok: false,
        error: confirmationRefusalMessage("executor_execute", ` preflight matched destructive pattern(s): ${hits.join(", ")}; pass confirm:true to run anyway or preflight:"off"`),
        code: "confirmation_required",
        confirmationTier: "destructive",
        patterns: hits,
        preflightWarnings: hits,
        tool: "executor_execute",
        requires: ["confirm"],
      }, true);
    }
    const timeoutMs = typeof args.timeoutMs === "number" ? args.timeoutMs : 30_000;
    const wantDiff = args.diff === true;
    const wantRollback = args.rollback === true;
    // diff:true / rollback:true orchestration: snapshot -> execute -> snapshot -> diff (-> revert).
    // Absent/false keeps the byte-identical flow below (no snapshot jobs).
    let beforeSnap: Awaited<ReturnType<typeof captureSnapshot>> | null = null;
    if (wantDiff || wantRollback) {
      beforeSnap = await captureSnapshot({ depth: 3, maxNodes: 5000, withProps: true }, timeoutMs, clientOf(args), { respectCache: false });
    }
    // Enrichment (opt-in): gcinfo() around the main dispatch when scanned.
    const gcNum = (v: unknown): number | null => {
      if (typeof v === "number" && Number.isFinite(v)) return v;
      if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
      if (v !== null && typeof v === "object" && !Array.isArray(v)) {
        const r = v as Record<string, unknown>;
        for (const k of ["value", "gcinfo", "memoryKb", "memory"]) {
          const n = gcNum(r[k]);
          if (n !== null) return n;
        }
      }
      return null;
    };
    let gcBefore: number | null = null;
    let enrichNote: string | undefined;
    const gcinfoNow = async (): Promise<{ value?: number; error?: string }> => {
      try {
        const r = await submitTargeted("execute", { code: "return gcinfo()" }, timeoutMs, clientOf(args));
        if (!r.ok) return { error: r.error ?? "gcinfo job failed" };
        const n = gcNum(r.value ?? null);
        return n === null ? { error: "gcinfo returned a non-numeric value" } : { value: n };
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) };
      }
    };
    if (args.enrich === true) {
      if (!scannedPresentHas("gcinfo")) {
        enrichNote = "enrich requested but gcinfo is not present in the capability scan; memoryDeltaKb omitted";
      } else {
        const b = await gcinfoNow();
        if (b.value !== undefined) gcBefore = b.value;
        else enrichNote = `gcinfo before failed (${b.error ?? "unknown"}); memoryDeltaKb omitted`;
      }
    }
    const dispatchStart = Date.now();
    const result = args.broadcast === true
      ? await dispatchMulti("execute", { code: args.code }, timeoutMs)
      : await dispatch("execute", { code: args.code }, { timeoutMs, client: clientOf(args) });
    const elapsedMs = Date.now() - dispatchStart;
    let gcAfter: number | null = null;
    if (args.enrich === true && gcBefore !== null) {
      const a2 = await gcinfoNow();
      if (a2.value !== undefined) gcAfter = a2.value;
      else enrichNote = `gcinfo after failed (${a2.error ?? "unknown"}); memoryDeltaKb omitted`;
    }
    // Merge enrichment (elapsed/hint/memory) into the execute result body.
    let body: Record<string, unknown> = { ok: result.isError !== true };
    try {
      const first = result.content[0];
      if (first && first.type === "text") {
        const parsed = JSON.parse(first.text) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed;
      }
    } catch { /* keep synthesized body */ }
    // `logs` is always present as an array (targeted and broadcast): an
    // executor that emitted no console output must not force callers to
    // guard for undefined (friction fix 15).
    if (!Array.isArray(body.logs)) body = { ...body, logs: [] };
    body = { ...body, elapsedMs };
    if (typeof body.error === "string") {
      const hint = hintForError(body.error);
      if (hint) body = { ...body, errorHint: hint };
    }
    if (gcBefore !== null && gcAfter !== null) body = { ...body, memoryDeltaKb: gcAfter - gcBefore };
    else if (enrichNote !== undefined) body = { ...body, enrichNote };
    if (mode === "warn" && hits.length > 0) body = { ...body, preflightWarnings: hits };
    // Additive API-typo guard: included only when non-empty (documented decision).
    if (typeof args.code === "string") {
      const apiWarnings = guardApiUsage(args.code);
      if (apiWarnings.length > 0) body = { ...body, apiWarnings };
    }
    // Bound huge returned strings (loader allows 20M-char strings); logs
    // and error pass through untouched, under-cap bodies are unchanged.
    const boundState = { truncated: false, originalChars: 0 };
    const boundedBody = boundExecuteResultStrings(body, boundState) as Record<string, unknown>;
    const shapedBody: Record<string, unknown> = boundState.truncated
      ? { ...boundedBody, valueTruncated: true, valueTruncatedOriginalChars: boundState.originalChars }
      : body;
    if (!wantDiff && !wantRollback) {
      return textResult(shapedBody, result.isError === true);
    }
    if (!beforeSnap || !beforeSnap.ok) {
      const errMsg = beforeSnap?.error ?? "before snapshot failed";
      const extra: Record<string, unknown> = {};
      if (wantDiff) extra.diff = { error: errMsg };
      if (wantRollback) extra.rollback = { error: errMsg };
      return textResult({ ...shapedBody, ...extra }, result.isError === true);
    }
    const afterSnap = await captureSnapshot({ depth: 3, maxNodes: 5000, withProps: true }, timeoutMs, clientOf(args), { respectCache: false });
    if (!afterSnap.ok) {
      const errMsg = afterSnap.error ?? "after snapshot failed";
      const extra: Record<string, unknown> = {};
      if (wantDiff) extra.diff = { error: errMsg, beforeId: beforeSnap.id ?? null };
      if (wantRollback) extra.rollback = { error: errMsg };
      return textResult({ ...shapedBody, ...extra }, result.isError === true);
    }
    const allChanges = diffJson(beforeSnap.value ?? null, afterSnap.value ?? null);
    const changes = allChanges.slice(0, 100000);
    const diffField: Record<string, unknown> = {
      beforeId: beforeSnap.id ?? null,
      afterId: afterSnap.id ?? null,
      fromId: beforeSnap.id ?? null,
      toId: afterSnap.id ?? null,
      changeCount: allChanges.length,
      changes,
      summary: { changeCount: allChanges.length, truncated: allChanges.length > changes.length },
      truncated: allChanges.length > changes.length,
    };
    if (!wantRollback) {
      return textResult({ ...shapedBody, diff: diffField }, result.isError === true);
    }
    // Rollback revert runs even when the execute dispatch errored (partial
    // changes may already have landed); per-item failures are collected.
    const revert = await runRollbackRevert({
      beforeValue: beforeSnap.value ?? null,
      afterValue: afterSnap.value ?? null,
      changes: allChanges,
      timeoutMs,
      client: clientOf(args),
    });
    const rollbackField: Record<string, unknown> = {
      reverted: revert.reverted,
      errors: revert.errors,
      diff: { changeCount: allChanges.length, beforeId: beforeSnap.id ?? null, afterId: afterSnap.id ?? null },
    };
    return textResult({ ...shapedBody, ...(wantDiff ? { diff: diffField } : {}), rollback: rollbackField }, result.isError === true);
  });

  regTool("executor_compile", {
    description: "Compile-check Luau code in the connected client via the loader compile job (loadstring-gated soft verdict {compiled, error?}); never runs the code. Returns the verdict passthrough {ok:true, compiled, error?} plus additive apiWarnings (catalog API-typo guard) only when non-empty. Note stale in-client loaders lack the compile handler until self-update; job errors surface honestly.",
    inputSchema: { code: z.string(), timeoutMs: num, client: str },
  }, async (args: Args) => {
    if (typeof args.code !== "string" || args.code.trim().length === 0) {
      return textResult({ ok: false, error: "executor_compile requires code (non-empty string)", code: "invalid_argument" }, true);
    }
    const g = gate(REQUIRED["executor_compile"] ?? [], bridge.getCapabilities(), { toolName: "executor_compile", clientKey: bridge.clientStatus().clientKey });
    if (!g.ok) return textResult({ ok: false, error: g.message ?? "capability gate blocked dispatch", code: "capability_gate_blocked" }, true);
    const timeoutMs = typeof args.timeoutMs === "number" ? args.timeoutMs : 30_000;
    try {
      const result = await submitTargeted("compile", { code: args.code }, timeoutMs, clientOf(args));
      if (!result.ok) return textResult({ ok: false, error: result.error ?? "job failed", value: result.value, ...(result.logs ? { logs: result.logs } : {}) }, true);
      const rec = (result.value !== null && typeof result.value === "object" && !Array.isArray(result.value))
        ? result.value as Record<string, unknown> : null;
      const apiWarnings = guardApiUsage(args.code);
      return textResult({
        ok: true,
        compiled: rec && typeof rec.compiled === "boolean" ? rec.compiled : false,
        ...(rec ?? {}),
        ...(rec && typeof rec.error === "string" ? { error: rec.error } : {}),
        ...(apiWarnings.length > 0 ? { apiWarnings } : {}),
        ...(result.logs ? { logs: result.logs } : {}),
      });
    } catch (e) { return routeErrorResult(e); }
  });

  regTool("executor_status", {
    description: "Bridge/client status and cached capability summary. Does not dispatch or guess.",
    inputSchema: {},
  }, async () => {
    const caps = bridge.getCapabilities();
    const status = bridge.clientStatus();
    let clients: unknown = (status as { clients?: unknown }).clients ?? [];
    try {
      if (typeof bridge.listClients === "function") clients = bridge.listClients();
    } catch { /* keep status.clients fallback */ }
    // Additive: append-only audit log tail (flush pending writes first; never fails).
    let auditTail: unknown[] = [];
    try { auditTail = await readAuditTail(20); } catch { auditTail = []; }
    return textResult({
      // Real clientKey persisted by the bridge from the loader's polls/logs/
      // results/capabilities posts; null only when no client ever sent one.
      // Never fabricated/guessed from the capability scan.
      ok: true, clientKey: status.clientKey, executor: caps?.executor ?? status.executor ?? null,
      clients,
      cache: cache.stats(),
      // Additive top-level metrics: clientStatus().metrics (Bridge.metrics snapshot);
      // fall back to bridge.metrics() when a fake/older status omits it.
      ...(() => {
        const m = (status as { metrics?: unknown }).metrics ?? (typeof (bridge as unknown as { metrics?: unknown }).metrics === "function" ? (bridge as unknown as { metrics: () => unknown }).metrics() : undefined);
        return m !== undefined ? { metrics: m } : {};
      })(),
      bridge: status,
      capabilities: caps ? { executor: caps.executor, clientKey: status.clientKey, scannedAt: caps.scannedAt, present: caps.present, missing: caps.missing } : null,
      durability: {
        savedAt: deps.durabilityState?.savedAt ?? null,
        restored: deps.durabilityState?.restored ?? false,
        ...(deps.durabilityState?.filePath ? { filePath: deps.durabilityState.filePath } : {}),
      },
      recentLogs: bridge.getLogs(20),
      auditTail,
    });
  });

  regTool("client_select", {
    description: "Pin the sticky default Roblox client for calls that omit `client` (bridge selectClient); pass client:null to clear. Explicit per-call `client` still overrides per call.",
    inputSchema: { client: z.union([z.string(), z.null()]).optional() },
  }, async (a: Args) => {
    const client = a.client === null || a.client === undefined ? null : (typeof a.client === "string" ? a.client : null);
    try {
      if (typeof bridge.selectClient !== "function") return errResult("bridge does not support client_select (selectClient unavailable)");
      const selected = bridge.selectClient(client);
      let clients: unknown = [];
      try { if (typeof bridge.listClients === "function") clients = bridge.listClients(); } catch { /* best-effort */ }
      const selectedClientKey = selected && typeof selected === "object" ? (selected as { clientKey?: string }).clientKey ?? client : client;
      return textResult({ ok: true, client, selectedClientKey: selectedClientKey ?? null, selected: selected ?? null, clients });
    } catch (e) { return routeErrorResult(e); }
  });

  regTool("client_alias", {
    description: "Set (or clear with alias:null) a human alias for a connected Roblox client session (bridge setClientAlias; in-memory only, freed when the session expires). Alias must match ^[A-Za-z0-9._-]{1,32}$ and be unique across live clients (alias_in_use / invalid_alias / unknown_client). Later calls may target the client by exact key, then alias, then raw executor name.",
    inputSchema: { client: z.string(), alias: z.union([z.string(), z.null()]) },
  }, async (a: Args) => {
    const client = typeof a.client === "string" ? a.client : "";
    if (!client) return errResult("client_alias requires client (non-empty string)", "invalid_argument");
    if (!("alias" in a) || (a.alias !== null && typeof a.alias !== "string")) return errResult("client_alias requires alias (string or null to clear)", "invalid_argument");
    try {
      const setter = (bridge as unknown as { setClientAlias?: (k: string, al: string | null) => unknown }).setClientAlias;
      if (typeof setter !== "function") return errResult("bridge does not support client_alias (setClientAlias unavailable)");
      const entry = setter.call(bridge, client, a.alias as string | null);
      return textResult({ ok: true, client, alias: a.alias as string | null, entry: entry ?? null });
    } catch (e) { return routeErrorResult(e); }
  });

  regTool("instance_tree", {
    description: "Get a bounded instance tree from the game (root path, depth/child caps). Repeat calls with same effective client+args+scanVersion within the tree-cache TTL (10s) are served from the result cache (cache:\"hit\"); mutations and teleport/server_hop success clear the cache. shape:\"compact\" returns the compactTree digest (compact-v1 short-key nodes + class histogram) instead of the full tree; shape:\"compact-path\" additionally preserves each node's source path as `p` (avoids a by-name instance_find/instance_properties refetch when sibling names repeat).",
    inputSchema: { root: str, path: str, maxDepth: num, maxChildren: num, timeoutMs: num, client: str, shape: z.enum(["compact", "compact-path"]).optional() },
  }, async (a: Args) => {
    const g = gate(REQUIRED["instance_tree"] ?? [], bridge.getCapabilities(), { toolName: "instance_tree", clientKey: bridge.clientStatus().clientKey });
    if (!g.ok) return textResult({ ok: false, error: g.message ?? "capability gate blocked dispatch", code: "capability_gate_blocked" }, true);
 // forward canonical loader key depth (from maxDepth) and keep
    // maxChildren (per-node child cap); the loader accepts both names and
    // echoes the effective bounds, mirrored top-level additively below.
    const payload = stripTimeout(a);
    delete payload.shape;
    if (typeof a.maxDepth === "number") { payload.depth = a.maxDepth; delete payload.maxDepth; }
    const compactShape = a.shape === "compact" || a.shape === "compact-path";
    const compactPathShape = a.shape === "compact-path";
    const timeoutMs = typeof a.timeoutMs === "number" ? a.timeoutMs : 30_000;
    const client = clientOf(a);
    const key = cacheKeyFor("instance_tree", effectiveClientKey(a), payload, scanVersionOfClient(a));
    const shapeValue = (value: unknown): unknown =>
      compactPathShape ? compactTree(value, { includePath: true }) : compactShape ? compactTree(value) : value;
    const hit = cache.get(key) as { value?: unknown; logs?: unknown } | undefined;
    if (hit !== undefined) {
      const echo = treeEcho(hit.value);
      return textResult({ ok: true, value: shapeValue(hit.value ?? null), ...echo, ...(hit.logs ? { logs: hit.logs } : {}), cache: "hit" });
    }
    try {
      const result = await submitTargeted("instance_tree", payload, timeoutMs, client);
      if (!result.ok) return textResult({ ok: false, error: result.error ?? "job failed", value: result.value, logs: result.logs }, true);
      cache.set(key, { value: result.value ?? null, logs: result.logs }, { ttlMs: TREE_CACHE_TTL_MS });
      const echo = treeEcho(result.value);
      return textResult({ ok: true, value: shapeValue(result.value ?? null), ...echo, ...(result.logs ? { logs: result.logs } : {}) });
    } catch (e) { return routeErrorResult(e); }
  });

  regTool("instance_search", {
    description: "Search instances by name/class/path in the game. maxResults (canonical; legacy limit accepted) caps hits; result value is the page array with totalCount/truncated mirrored from the loader totals (same contract as instance_find).",
    inputSchema: { query: str, name: str, className: str, path: str, maxResults: num, limit: num, timeoutMs: num, client: str },
  }, async (a: Args) => {
    const bad = limitInvalid("instance_search", a.maxResults, "maxResults") ?? limitInvalid("instance_search", a.limit, "limit");
    if (bad) return bad;
    const payload: Args = { ...a };
 // loader reads maxResults first (limit legacy); normalize both so
    // the page cap is always honoured and totals come back unwrapped.
    const cap = typeof a.maxResults === "number" ? a.maxResults : typeof a.limit === "number" ? a.limit : undefined;
    if (cap !== undefined) { payload.maxResults = Math.floor(cap); payload.limit = Math.floor(cap); }
    return unwrapListResult(
      await jobTool("instance_search", "instance_search", payload, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined),
      "matches",
    );
  });

  regTool("instance_properties", {
    description: "Read properties of one instance (path, or name/className first match) via the loader. Explicit properties win; otherwise ReflectionService (useReflection, default true), or — with useReflection:false — the server-side property catalog list for className (payload.properties + propertiesSource:\"catalog\").",
    inputSchema: { path: str, name: str, className: str, properties: z.array(z.string()).optional(), useReflection: z.boolean().optional(), maxProps: num, timeoutMs: num, client: str },
  }, async (a: Args) => {
    const payload = stripTimeout(a);
    const explicit = Array.isArray(a.properties) ? (a.properties as string[]) : undefined;
    if (explicit === undefined && a.useReflection === false) {
      payload.properties = resolvePropertyList(typeof a.className === "string" ? a.className : "");
      payload.propertiesSource = "catalog";
      delete payload.useReflection;
    } else if (explicit === undefined) {
      payload.useReflection = true;
    }
    return dispatch("instance_properties", payload, {
      gated: true, toolName: "instance_properties", required: [],
      timeoutMs: typeof a.timeoutMs === "number" ? a.timeoutMs : undefined, client: clientOf(a),
    });
  });

  regTool("instance_find", {
    description: "Find instances by className (IsA hierarchy), namePattern substring, tag, attribute, or propertyEquals via the loader; paged with limit/cursor. Loader control fields (cursor, nextCursor, snapshotId, cached, snapshotAt, cache TTL/cap, totals) are mirrored as plain top-level values — pass the top-level nextCursor (or cursor) back as cursor to continue paging.",
    inputSchema: {
      className: str, namePattern: str, tag: str,
      attribute: z.object({ name: z.string(), value: z.unknown().optional() }).optional(),
      propertyEquals: z.object({ property: z.string(), value: z.unknown().optional() }).optional(),
      limit: num, cursor: z.union([z.string(), z.number()]).optional(), rootPath: str, timeoutMs: num, client: str,
    },
  }, async (a: Args) => {
    const bad = limitInvalid("instance_find", a.limit);
    if (bad) return bad;
    // Loader cursor is a stringified integer offset (returns cursor/nextCursor
    // as strings); normalize number|string inputs to that canonical form and
 // reject anything else typed, before dispatch (cursor passthrough
    // stays normalized end-to-end so paging never restarts from page 1).
    let payload: Args = a;
    if (a.cursor !== undefined) {
      const c = normalizeCursorOffset(a.cursor);
      if (!c.ok || c.value === undefined) return errResult(`instance_find: ${c.error ?? "invalid cursor"}`, "invalid_argument");
      payload = { ...a, cursor: c.value };
    }
    const res = await jobTool("instance_find", "instance_find", payload, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined);
    return liftControlFields(res, INSTANCE_FIND_CONTROL_FIELDS);
  });

  regTool("class_histogram", {
    description: "Count instances by class (and top-level service/child) from the loader in one bounded pass; counts only.",
    inputSchema: { rootPath: str, maxNodes: num, timeoutMs: num, client: str },
  }, async (a: Args) => jobTool("class_histogram", "class_histogram", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  regTool("services_inventory", {
    description: "Probe known services with FindService only (optional explicit services list) from the loader; client-side presence only.",
    inputSchema: { services: z.array(z.string()).optional(), timeoutMs: num, client: str },
  }, async (a: Args) => jobTool("services_inventory", "services_inventory", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  regTool("game_explorer_report", {
    description: "Server-side explorer completeness report reconciling a class histogram, an instance tree, and optional per-path property results. Supply histogram/tree payloads to run fully offline; omit either one to fetch it live from the client (class_histogram / instance_tree jobs; errors clearly with no client).",
    inputSchema: {
      histogram: z.unknown().optional(), tree: z.unknown().optional(),
      propertiesByPath: z.unknown().optional(), properties: z.unknown().optional(),
      rootPath: str, timeoutMs: num, client: str,
    },
  }, async (a: Args) => {
    const timeoutMs = typeof a.timeoutMs === "number" ? a.timeoutMs : 30_000;
    const client = clientOf(a);
    let histogram: unknown = a.histogram;
    let tree: unknown = a.tree;
    const fetched: string[] = [];
    try {
      if (histogram === undefined) {
        const payload: Args = typeof a.rootPath === "string" ? { rootPath: a.rootPath } : {};
        const r = await submitTargeted("class_histogram", payload, timeoutMs, client);
        if (!r.ok) return textResult({ ok: false, error: `game_explorer_report: live class_histogram fetch failed (no client connected or job failed): ${r.error ?? "job failed"}`, value: r.value ?? null }, true);
        histogram = r.value ?? null;
        fetched.push("class_histogram");
      }
      if (tree === undefined) {
        const payload: Args = typeof a.rootPath === "string" ? { root: a.rootPath } : {};
        const r = await submitTargeted("instance_tree", payload, timeoutMs, client);
        if (!r.ok) return textResult({ ok: false, error: `game_explorer_report: live instance_tree fetch failed (no client connected or job failed): ${r.error ?? "job failed"}`, value: r.value ?? null }, true);
        tree = r.value ?? null;
        fetched.push("instance_tree");
      }
    } catch (e) {
      return routeErrorResult(e);
    }
    const propertiesByPath = a.propertiesByPath !== undefined ? a.propertiesByPath : a.properties;
    const report = buildCompletenessReport({
      histogram: histogram as HistogramInput | undefined,
      tree,
      ...(propertiesByPath !== undefined ? { properties: propertiesByPath as Record<string, unknown> } : {}),
    });
    return textResult({ ok: true, report, summary: renderExplorerSummary(report), fetched });
  });

  // --- Presentation tools: client job / stored profile, then pure-TS
  // rendering (treeRender/beautify/outline/report/inventory) server-side ---

  type DecompileOutcome =
    | { ok: true; source: string; meta: Record<string, unknown> }
    | { ok: false; result: ToolResult };
 // an in-client decompile failure can arrive either as a failed job
  // (r.ok === false) or as a successful job whose value is {ok:false,
  // errorCategory:"decompile_failed", ...} (the loader's bytecode/constants
  // fallback). Both must surface a typed decompile_failed envelope, never
  // parse error prose as Lua source.
  function decompileCategoryOf(value: unknown): string | undefined {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    const rec = value as Record<string, unknown>;
    if (typeof rec.errorCategory === "string" && rec.errorCategory.length > 0) return rec.errorCategory;
    if (rec.ok === false) return "decompile_failed";
    return undefined;
  }
  // Tools-side guard mirroring the loader's looksLikeErrorText (defense in
  // depth for a stale in-client loader): only the first line is inspected for
  // decompile/HTTP-failure comment markers, so legitimate script comments
  // later in real source are safe.
  function looksLikeDecompileErrorText(s: string): boolean {
    const t = s.trim().toLowerCase();
    if (t.length === 0) return true;
    if (t.startsWith("-- error") || t.startsWith("error:")) return true;
    if (t.includes("failed to decompile")) return true;
    const firstLine = t.split("\n", 1)[0] ?? t;
    if (firstLine.startsWith("--")) {
      const hasDecompile = firstLine.includes("decompile");
      const hasFail = firstLine.includes("fail") || firstLine.includes("http 4") || firstLine.includes("http 5");
      if (hasDecompile && hasFail) return true;
    }
    return false;
  }
 // the loader delivers decompile failures as a job VALUE
  // {ok:false, errorCategory, error, fallback?, constants?} (the bridge job
  // itself succeeded). Surface them as a typed isError result instead of
  // ok:true with fabricated/error source.
  function decompileValueErrorResult(value: unknown, toolName = "script_decompile"): ToolResult | null {
    if (typeof value === "string") {
      if (looksLikeDecompileErrorText(value)) {
        return textResult({ ok: false, error: `${toolName}: decompile failed: ${value.slice(0, 300)}`, errorCategory: "decompile_failed", value }, true);
      }
      return null;
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    const rec = value as Record<string, unknown>;
    const cat = decompileCategoryOf(rec);
    if (cat === undefined && typeof rec.source === "string" && !looksLikeDecompileErrorText(rec.source)) return null;
    const category = cat ?? "decompile_failed";
    const errMsg = typeof rec.error === "string" && rec.error.length > 0 ? rec.error : `${toolName}: decompile failed (${category})`;
    return textResult({
      ...rec,
      ok: false,
      error: errMsg,
      errorCategory: category,
      value: rec,
      ...(rec.fallback === true ? { fallback: true } : {}),
      ...(rec.note !== undefined ? { note: rec.note } : {}),
      ...(rec.constants !== undefined ? { constants: rec.constants } : {}),
    }, true);
  }
  /** MB-29: source length / paging stats read from a decompile value. */
  function sourceStatsOf(meta: Record<string, unknown>, sourceChars?: number): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (sourceChars !== undefined) out.sourceChars = sourceChars;
    else if (typeof meta.totalLength === "number") out.sourceChars = meta.totalLength;
    if (typeof meta.totalLength === "number") out.totalLength = meta.totalLength;
    if (typeof meta.byteLength === "number") out.byteLength = meta.byteLength;
    if (typeof meta.truncated === "boolean") out.truncated = meta.truncated;
    if (typeof meta.offset === "number") out.offset = meta.offset;
    if (typeof meta.nextOffset === "number") out.nextOffset = meta.nextOffset;
    return out;
  }
  async function decompileSource(toolName: string, a: Args): Promise<DecompileOutcome> {
    const g = gate(REQUIRED[toolName] ?? [], bridge.getCapabilities(), { toolName, clientKey: bridge.clientStatus().clientKey });
    if (!g.ok) return { ok: false, result: errResult(g.message ?? "capability gate blocked dispatch", "capability_gate_blocked") };
    const target = a.target ?? a.path ?? a.name ?? a.script ?? a.instancePath;
    if (!((typeof target === "string" && target.length > 0) || typeof target === "number")) {
      return { ok: false, result: errResult(`${toolName}: missing target (path, name, script, or instancePath expected)`) };
    }
    const payload: Args = { target };
    if (typeof a.name === "string") payload.name = a.name;
    if (typeof a.path === "string") payload.path = a.path;
    const timeoutMs = typeof a.timeoutMs === "number" ? a.timeoutMs : 30_000;
    try {
      const r = await submitTargeted("script_decompile", payload, timeoutMs, clientOf(a));
      if (!r.ok) {
        const cat = decompileCategoryOf(r.value);
        return {
          ok: false,
          result: textResult({
            ok: false, error: r.error ?? "job failed", value: r.value, logs: r.logs,
            ...(cat !== undefined ? { errorCategory: cat } : {}),
          }, true),
        };
      }
      const value = r.value;
      if (typeof value === "string") {
        if (looksLikeDecompileErrorText(value)) {
          return { ok: false, result: textResult({ ok: false, error: `${toolName}: decompile failed: ${value.slice(0, 300)}`, errorCategory: "decompile_failed", value }, true) };
        }
        return { ok: true, source: value, meta: {} };
      }
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        const rec = value as Record<string, unknown>;
        const cat = decompileCategoryOf(rec);
        if (cat !== undefined || typeof rec.source !== "string") {
          const category = cat ?? "decompile_failed";
          const errMsg = typeof rec.error === "string" && rec.error.length > 0 ? rec.error : `${toolName}: decompile failed (${category})`;
          return {
            ok: false,
            result: textResult({
              ok: false, error: errMsg, errorCategory: category, value: rec,
              ...(rec.fallback === true ? { fallback: true } : {}),
              ...(rec.note !== undefined ? { note: rec.note } : {}),
              ...(rec.constants !== undefined ? { constants: rec.constants } : {}),
            }, true),
          };
        }
        if (looksLikeDecompileErrorText(rec.source)) {
          return { ok: false, result: textResult({ ok: false, error: `${toolName}: decompile failed: ${rec.source.slice(0, 300)}`, errorCategory: "decompile_failed", value: rec }, true) };
        }
        return { ok: true, source: rec.source, meta: rec };
      }
      return { ok: false, result: textResult({ ok: false, error: `${toolName}: decompile job returned no source string`, value: value ?? null }, true) };
    } catch (e) {
      return { ok: false, result: routeErrorResult(e) };
    }
  }

  regTool("game_tree_render", {
    description: "Fetch an instance_tree job once (loader cap 10000 nodes) and render server-side as budgeted text/markdown (renderTree); pass cursor for the next page — pages reuse the cached tree (instance_tree cache, 10s TTL) instead of refetching. Render budgets clamped by the renderer.",
    inputSchema: { rootPath: str, path: str, root: str, maxDepth: num, maxNodes: num, maxChars: num, cursor: str, format: str, timeoutMs: num, client: str },
  }, async (a: Args) => {
    const g = gate([], bridge.getCapabilities());
    if (!g.ok) return errResult(g.message ?? "no scan");
    const rootPath = typeof a.rootPath === "string" ? a.rootPath : typeof a.path === "string" ? a.path : typeof a.root === "string" ? a.root : undefined;
    // Fetch payload carries only the effective root/depth: cursor, format,
    // maxChars and the render-node budget are render-side, so every page
    // of one logical tree shares a single instance_tree result-cache entry
    // (same cache, key and 10s TTL as instance_tree; the existing
    // mutation/teleport cache-clear paths invalidate it wholesale). The
    // explicit maxNodes caps the one fetch at the loader's 10000-node
    // bound (67 render pages at the 150-node default); it stays out of
    // the cache key because instance_tree entries carry no maxNodes key
    // (the loader defaults it to 10000), keeping both tools on the same
    // effective fetch.
    const payload: Args = {};
    if (rootPath !== undefined) payload.path = rootPath;
    if (typeof a.maxDepth === "number") payload.depth = a.maxDepth;
    payload.maxNodes = 10000;
    const cachePayload: Args = { ...payload };
    delete cachePayload.maxNodes;
    const key = cacheKeyFor("instance_tree", effectiveClientKey(a), cachePayload, scanVersionOfClient(a));
    const timeoutMs = typeof a.timeoutMs === "number" ? a.timeoutMs : 30_000;
    let treeValue: unknown;
    let cacheHit = false;
    const hit = cache.get(key) as { value?: unknown; logs?: unknown } | undefined;
    if (hit !== undefined) {
      treeValue = hit.value ?? null;
      cacheHit = true;
    } else {
      let r: Awaited<ReturnType<typeof submitTargeted>>;
      try {
        r = await submitTargeted("instance_tree", payload, timeoutMs, clientOf(a));
      } catch (e) { return routeErrorResult(e); }
      if (!r.ok) return textResult({ ok: false, error: r.error ?? "job failed", value: r.value ?? null, logs: r.logs }, true);
      treeValue = r.value ?? null;
      cache.set(key, { value: treeValue, logs: r.logs }, { ttlMs: TREE_CACHE_TTL_MS });
    }
    const format: TreeFormat = a.format === "markdown" ? "markdown" : "text";
    const rendered = renderTree(treeValue, {
      format,
      ...(typeof a.maxDepth === "number" ? { maxDepth: a.maxDepth } : {}),
      ...(typeof a.maxNodes === "number" ? { maxNodes: a.maxNodes } : {}),
      ...(typeof a.maxChars === "number" ? { maxChars: a.maxChars } : {}),
      ...(typeof a.cursor === "string" ? { cursor: a.cursor } : {}),
    });
    return textResult({
      ok: true, output: rendered.output, rendered: rendered.output, text: rendered.output,
      truncated: rendered.truncated, nextCursor: rendered.nextCursor ?? null,
      format: rendered.format, stats: rendered.stats, warnings: rendered.warnings,
      ...(cacheHit ? { cache: "hit" } : {}),
    });
  });

  regTool("script_beautify", {
    description: "Decompile a script (decompile/getscriptbytecode gate, a la script_decompile) and beautify the source server-side (StyLua when available, else clean-room). Returns the beautified source; the live script is never modified. Opt-ins (default off, output byte-identical when off): cleanup:true strips sourced decompiler artifacts, rename:true applies heuristic local renames; applied rules/renames are returned as cleanupApplied/renamesApplied.",
    inputSchema: { path: str, name: str, script: str, instancePath: str, target: str, cleanup: z.boolean().optional(), rename: z.boolean().optional(), timeoutMs: num, client: str },
  }, async (a: Args) => {
    const outcome = await decompileSource("script_beautify", a);
    if (!outcome.ok) return outcome.result;
    const b = await beautifyLuau(outcome.source, {
      ...(a.cleanup === true ? { cleanup: true } : {}),
      ...(a.rename === true ? { rename: true } : {}),
    });
    return textResult({
      ok: b.ok, source: b.output, mode: b.mode, changed: b.changed,
      errors: b.errors, warnings: b.warnings,
      ...(b.cleanupApplied !== undefined ? { cleanupApplied: b.cleanupApplied } : {}),
      ...(b.renamesApplied !== undefined ? { renamesApplied: b.renamesApplied } : {}),
      ...(b.fallbackReason ? { fallbackReason: b.fallbackReason } : {}),
      ...(typeof outcome.meta.name === "string" ? { name: outcome.meta.name } : {}),
      ...(typeof outcome.meta.path === "string" ? { path: outcome.meta.path } : {}),
      ...(typeof outcome.meta.mode === "string" ? { sourceMode: outcome.meta.mode } : {}),
      ...sourceStatsOf(outcome.meta, outcome.source.length),
    }, !b.ok);
  });

  regTool("script_outline", {
    description: "Outline a script as JSON (top-level items, functions, exports, requires, services, remote calls, signals, rename heuristics). Pass source to outline it directly with no client round-trip; otherwise decompiles path/name first (decompile/getscriptbytecode gate). Additive source stats (sourceChars/totalLength/truncated/offset/nextOffset) disclose when only a paged slice was outlined.",
    inputSchema: { path: str, name: str, script: str, instancePath: str, target: str, source: str, timeoutMs: num, client: str },
  }, async (a: Args) => {
    if (typeof a.source === "string") {
      const outline = outlineLuau(a.source, {
        scriptPath: typeof a.path === "string" ? a.path : typeof a.name === "string" ? a.name : "",
      });
      return textResult({ ok: true, outline, ...outline, sourceChars: a.source.length, ...sourceStatsOf({ totalLength: a.source.length, truncated: false }) });
    }
    const outcome = await decompileSource("script_outline", a);
    if (!outcome.ok) return outcome.result;
    const outline = outlineLuau(outcome.source, {
      scriptPath: typeof outcome.meta.path === "string" ? outcome.meta.path : typeof a.path === "string" ? a.path : typeof a.name === "string" ? a.name : "",
      ...(typeof outcome.meta.class === "string" ? { className: outcome.meta.class } : {}),
      ...(typeof outcome.meta.className === "string" ? { className: outcome.meta.className } : {}),
    });
    return textResult({
      ok: true, outline, ...outline,
      ...sourceStatsOf(outcome.meta, outcome.source.length),
      ...(typeof outcome.meta.name === "string" ? { name: outcome.meta.name } : {}),
      ...(typeof outcome.meta.path === "string" ? { path: outcome.meta.path } : {}),
    });
  });

  regTool("game_profile_report", {
    description: "Render a stored GameProfile (GameProfileStore) as a markdown report. Payload-only v1: errors clearly when no profile is stored for the place (run harvest/profile ingest first); never fetches live.",
    inputSchema: { placeId: z.union([z.string(), z.number()]), place_id: str },
  }, async (a: Args) => {
    const placeId = a.placeId ?? a.place_id;
    if (!((typeof placeId === "string" && placeId.length > 0) || typeof placeId === "number")) {
      return textResult({ ok: false, code: "invalid_argument", error: "game_profile_report: missing placeId (string or number expected)" }, true);
    }
    let profile: unknown;
    try {
      profile = await profileStore.get(placeId);
    } catch (e) {
      return textResult({ ok: false, error: e instanceof Error ? e.message : String(e), placeId: String(placeId) }, true);
    }
    if (profile === null || profile === undefined) {
      return textResult({ ok: false, code: "not_found", error: `no profile for place ${String(placeId)} - run harvest/profile ingest first`, placeId: String(placeId) }, true);
    }
    const report = renderReport(profile as Record<string, unknown>);
    return textResult({
      ok: true, placeId: String(placeId), markdown: report.markdown, rendered: report.markdown, report: report.markdown,
      truncated: report.truncated, sections: report.sections, errors: report.errors,
    });
  });

  regTool("remote_inventory", {
    description: "Fetch remote_list from the client (RemoteEvent/UnreliableRemoteEvent/RemoteFunction) and build + render a grouped remote inventory server-side (markdown by default).",
    inputSchema: { limit: num, format: str, timeoutMs: num, client: str },
  }, async (a: Args) => {
    const g = gate([], bridge.getCapabilities());
    if (!g.ok) return errResult(g.message ?? "no scan");
    const payload: Args = typeof a.limit === "number" ? { limit: a.limit } : {};
    const timeoutMs = typeof a.timeoutMs === "number" ? a.timeoutMs : 30_000;
    let r: Awaited<ReturnType<typeof submitTargeted>>;
    try {
      r = await submitTargeted("remote_list", payload, timeoutMs, clientOf(a));
    } catch (e) { return routeErrorResult(e); }
    if (!r.ok) return textResult({ ok: false, error: r.error ?? "job failed", value: r.value ?? null, logs: r.logs }, true);
    let items: unknown[] = [];
    const value = r.value;
    if (Array.isArray(value)) items = value;
    else if (value !== null && typeof value === "object") {
      const rec = value as Record<string, unknown>;
      if (Array.isArray(rec.remotes)) items = rec.remotes;
      else if (Array.isArray(rec.items)) items = rec.items;
      else if (Array.isArray(rec.children)) items = rec.children;
      else items = [value];
    }
    const inventory = buildRemoteInventory(items as never[]);
    const format = a.format === "text" ? "text" : "markdown";
    const rendered = renderRemoteInventory(inventory, { format: format as "markdown" | "text" });
    return textResult({ ok: true, inventory, rendered, markdown: rendered, format });
  });

  regTool("remote_list", {
    description: "List RemoteEvents/UnreliableRemoteEvents/RemoteFunctions present in the game. Result value is the (possibly limit-truncated) array; totalCount/truncated mirror the loader totals so truncation is never silent. Paging: pass offset (or numeric cursor) to page; loader paging fields offset/pageSize/hasMore/nextOffset/cursor/pagingNote are mirrored as plain top-level values. Optional tools-side projections (fields keep-list, summaryOnly, maxChars) reshape output without changing the loader job or the reported totals. maxChars truncates on an item boundary (value stays a valid JSON array of whole items, truncated:true) — never mid-token.",
    inputSchema: { filter: str, limit: num, offset: num, cursor: z.union([z.string(), z.number()]).optional(), timeoutMs: num, client: str, fields: z.array(z.string()).optional(), summaryOnly: z.boolean().optional(), maxChars: num },
  }, async (a: Args) => {
    const bad = limitInvalid("remote_list", a.limit);
    if (bad) return bad;
    return unwrapListResult(
      await jobTool("remote_list", "remote_list", stripProjection(a), typeof a.timeoutMs === "number" ? a.timeoutMs : undefined),
      "remotes", projOf(a),
    );
  });

  regTool("remote_spy_start", {
    description: "Start the hook-based remote spy (requires hookmetamethod/hookfunction in scan). Optional filter/methods are stored on the spy and echoed by every state call: start, remote_events and remote_spy_poll report the same active/hooked/mode/filter/methods for one session (MB-38), so a hooked session can never report \"no hooks installed\".",
    inputSchema: { filter: str, methods: z.array(z.string()).optional(), timeoutMs: num, client: str },
  }, async (a: Args) => jobTool("remote_spy_start", "remote_spy_start", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  regTool("remote_spy_stop", {
    description: "Stop remote-spy recording. Reports active:false while keeping hooked/mode/filter/methods and a note that installed pass-through hooks remain (executor APIs expose no unhook).",
    inputSchema: { timeoutMs: num, client: str },
  }, async (a: Args) => jobTool("remote_spy_stop", "remote_spy_stop", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  regTool("remote_events", {
    description: "Read buffered remote-spy events from the client. The drained page also feeds the server-side RemoteShadowStore (direction-aware), so remote_schema learns arg shapes from these calls without a separate shadow_start. State fields (active/hooked/mode/filter/methods) use the same session state as remote_spy_start and remote_spy_poll (MB-38).",
    inputSchema: { limit: num, clear: z.boolean().optional(), timeoutMs: num, client: str },
  }, async (a: Args) => {
    const bad = limitInvalid("remote_events", a.limit);
    if (bad) return bad;
    const result = await jobTool("remote_events", "remote_events", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined);
    if (result.isError) return result;
    try {
      const first = result.content[0];
      if (!first || first.type !== "text") return result;
      const body = JSON.parse(first.text) as Record<string, unknown>;
      const rec = (body.value !== null && typeof body.value === "object" && !Array.isArray(body.value))
        ? body.value as Record<string, unknown> : null;
      const events = rec && Array.isArray(rec.events) ? rec.events : [];
      const feed = shadowStore.recordMany?.call(shadowStore, events, { clientKey: effectiveClientKey(a) }) ?? { stored: 0, skipped: 0 };
      return textResult({ ...body, schemaFeed: feed });
    } catch { return result; }
  });

  regTool("script_list", {
    description: "List scripts in the game. Result value is the (possibly limit-truncated) array; totalCount/truncated mirror the loader totals. Filters exclude/className/root/gameOnly pass through to the loader; paging passes offset (or numeric cursor) through to the loader and mirrors offset/pageSize/hasMore/nextOffset/cursor/pagingNote as plain top-level values; tools-side projections (fields, summaryOnly, maxChars) reshape output only. maxChars truncates on an item boundary (value stays a valid JSON array of whole items, truncated:true); unknown fields are named in caveats/unknownFields.",
    inputSchema: {
      filter: str, limit: num, offset: num, cursor: z.union([z.string(), z.number()]).optional(), timeoutMs: num, client: str,
      exclude: z.array(z.string()).optional(), className: str, root: str, gameOnly: z.boolean().optional(),
      fields: z.array(z.string()).optional(), summaryOnly: z.boolean().optional(), maxChars: num,
    },
  }, async (a: Args) => {
    const bad = limitInvalid("script_list", a.limit);
    if (bad) return bad;
    return unwrapListResult(
      await jobTool("script_list", "script_list", stripProjection(a), typeof a.timeoutMs === "number" ? a.timeoutMs : undefined),
      "scripts", projOf(a),
    );
  });

  regTool("script_search", {
    description: "Search scripts by query/name (script NAMES/paths only; for source content use scripts_search_corpus). On an empty result an additive hint points at scripts_search_corpus.",
    inputSchema: { query: z.string(), limit: num, timeoutMs: num, client: str },
  }, async (a: Args) => {
    const bad = limitInvalid("script_search", a.limit);
    if (bad) return bad;
    const result = await jobTool("script_search", "script_search", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined);
    if (result.isError) return result;
    try {
      const first = result.content[0];
      if (!first || first.type !== "text") return result;
      const body = JSON.parse(first.text) as Record<string, unknown>;
      const v = body.value;
      const rec = (v !== null && typeof v === "object" && !Array.isArray(v)) ? v as Record<string, unknown> : null;
      const arr = Array.isArray(v) ? v : (rec && Array.isArray(rec.scripts) ? rec.scripts as unknown[] : (rec && Array.isArray(rec.results) ? rec.results as unknown[] : null));
      if (arr === null) return result;
      const mirror: Record<string, unknown> = { ...body, value: arr };
      if (rec && typeof rec.total === "number") mirror.totalCount = rec.total;
      if (rec && typeof rec.truncated === "boolean") mirror.truncated = rec.truncated;
      if (arr.length > 0) return textResult(mirror);
      let corpusCount: number | undefined;
      try {
        if (typeof corpus.list === "function") {
          const entries = await corpus.list();
          if (Array.isArray(entries)) corpusCount = entries.length;
        }
      } catch { corpusCount = undefined; }
      return textResult({
        ...mirror,
        hint: "script_search matches script NAMES only; for source content use scripts_search_corpus (semantic/constants)",
        ...(corpusCount !== undefined ? { corpusCount } : {}),
      });
    } catch { return result; }
  });

  regTool("script_decompile", {
    description: "Decompile a script (requires decompile/getscriptbytecode in scan). Without offset, the tools layer auto-pages the loader (190k-char chunks, up to 5M chars assembled; paged/pages in the result) mirroring totalLength/truncated/nextOffset; with explicit offset/limit it returns that single loader slice (loader default limit 8000, clamped to 200000) — follow nextOffset while truncated. functionHandle (or handle=\"fn_...\" from connections_of/search_gc/function_protos) decompiles that closure via the executor's decompile(fn) instead of a script instance; many executors only decompile instances, so a closure failure returns the loader's typed error rather than fabricated source. Repeat calls for the same client+target are served from the result cache (cache:\"hit\").",
    inputSchema: { script: str, name: str, instancePath: str, path: str, target: str, functionHandle: str, handle: str, offset: num, limit: num, timeoutMs: num, client: str },
  }, async (a: Args) => {
    const g = gate(REQUIRED["script_decompile"] ?? [], bridge.getCapabilities(), { toolName: "script_decompile", clientKey: bridge.clientStatus().clientKey });
    if (!g.ok) return errResult(g.message ?? "capability gate blocked dispatch", "capability_gate_blocked");
    const payload = stripTimeout(a);
    const timeoutMs = typeof a.timeoutMs === "number" ? a.timeoutMs : 30_000;
    const client = clientOf(a);
    // Cache key: kind + effective client (explicit arg or bridge active/sticky) + script target args.
    const key = cacheKeyFor("decompile", effectiveClientKey(a), payload);
    // Paging passthrough: offset/limit ride in `payload` (stripTimeout only
    // strips timeoutMs/client); mirror loader paging fields top-level.
    const pagingOf = (value: unknown): Record<string, unknown> => {
      if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
      const rec = value as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      if (typeof rec.totalLength === "number") out.totalLength = rec.totalLength;
      if (typeof rec.truncated === "boolean") out.truncated = rec.truncated;
      if (typeof rec.nextOffset === "number") out.nextOffset = rec.nextOffset;
      if (typeof rec.offset === "number") out.offset = rec.offset;
      if (typeof rec.limit === "number") out.limit = rec.limit;
      return out;
    };
    const hit = cache.get(key) as { value?: unknown; logs?: unknown } | undefined;
    if (hit !== undefined) {
      return textResult({ ok: true, value: hit.value ?? null, ...pagingOf(hit.value), ...(hit.logs ? { logs: hit.logs } : {}), cache: "hit" });
    }
    // Auto-pagination (no explicit offset): assemble the full source via
    // loader offset/limit chunks instead of returning a silently truncated
    // first slice. Explicit offset/limit callers keep single-chunk behavior.
    if (a.offset === undefined) {
      let assembled = "";
      let totalLength = 0;
      let nextOffset = 0;
      let pages = 0;
      let lastLogs: unknown;
      let pageFailed = false;
      for (;;) {
        let r: Awaited<ReturnType<typeof submitTargeted>>;
        try {
          r = await submitTargeted("script_decompile", { ...payload, offset: nextOffset, limit: 190000 }, timeoutMs, client);
        } catch { pageFailed = true; break; }
        if (!r.ok) { pageFailed = true; break; }
        const vFail = decompileValueErrorResult(r.value, "script_decompile");
        if (vFail) return vFail;
        const rec = (r.value && typeof r.value === "object" && !Array.isArray(r.value)) ? r.value as Record<string, unknown> : {};
        if (pages === 0 && typeof rec.source !== "string" && typeof rec.totalLength !== "number") {
          // Loader without paging fields (stale in-client loader): treat this
          // single response as the legacy complete result — no second submit.
          cache.set(key, { value: r.value ?? null, logs: r.logs });
          return textResult({ ok: true, value: r.value ?? null, ...pagingOf(r.value), ...(r.logs ? { logs: r.logs } : {}) });
        }
        const part = typeof rec.source === "string" ? rec.source : "";
        assembled += part;
        lastLogs = r.logs;
        if (typeof rec.totalLength === "number") totalLength = rec.totalLength;
        pages++;
        const nx = typeof rec.nextOffset === "number" ? rec.nextOffset : null;
        if (rec.truncated !== true || nx === null || nx <= nextOffset) break;
        nextOffset = nx;
        if (assembled.length >= 5000000) break;
      }
      if (pages > 0 && assembled.length > 0) {
        const value = { source: assembled, totalLength: totalLength || assembled.length, truncated: totalLength > assembled.length, offset: 0, nextOffset: assembled.length };
        cache.set(key, { value, logs: lastLogs });
        return textResult({ ok: true, value, ...pagingOf(value), paged: true, pages, ...(pageFailed ? { pageError: "a later chunk failed; returning assembled prefix" } : {}), ...(lastLogs ? { logs: lastLogs } : {}) });
      }
      // pages===0 (first chunk failed): fall through to legacy error/fallback path.
    }
    try {
      const result = await submitTargeted("script_decompile", payload, timeoutMs, client);
      if (result.ok) {
        const vFail = decompileValueErrorResult(result.value, "script_decompile");
        if (vFail) return vFail;
      }
      if (!result.ok) {
        const origError = result.error ?? "job failed";
        const category = decompileErrorCategory(origError);
        const target = a.target ?? a.path ?? a.name ?? a.script ?? a.instancePath;
        // Honest near-match hints: resolve candidates from a fresh script_list
        // job (never fabricated). Empty array when the target is unknown or
        // script_list is unavailable.
        const near: string[] = [];
        if (category === "not_found" && (typeof target === "string" || typeof target === "number")) {
          try {
            const listR = await submitTargeted("script_list", { limit: 500 }, timeoutMs, client);
            if (listR.ok) {
              const v = listR.value;
              const arr = Array.isArray(v) ? v
                : (v !== null && typeof v === "object" && !Array.isArray(v) && Array.isArray((v as Record<string, unknown>).scripts)
                  ? (v as Record<string, unknown>).scripts as unknown[] : []);
              const candidates: string[] = [];
              for (const it of arr) {
                if (it !== null && typeof it === "object" && !Array.isArray(it)) {
                  const rec = it as Record<string, unknown>;
                  for (const k of ["path", "name", "scriptPath"]) {
                    if (typeof rec[k] === "string" && rec[k]) candidates.push(rec[k] as string);
                  }
                } else if (typeof it === "string" && it.length > 0) candidates.push(it);
              }
              near.push(...nearMatchHints(String(target), candidates));
            }
          } catch { /* hints are best-effort by design */ }
        }
        const origBody: Record<string, unknown> = {
          ok: false, error: origError, value: result.value, logs: result.logs,
          errorCategory: category, nearMatches: near,
        };
        // Bytecode-constants fallback: only when getscriptbytecode is scanned
        // present. Never fabricates source; returns constants only.
        if (!scannedPresentHas("getscriptbytecode")) return textResult(origBody, true);
        if (!((typeof target === "string" && target.length > 0) || typeof target === "number")) {
          return textResult({ ...origBody, fallbackError: "bytecode fallback unavailable: missing target (path, name, script, or instancePath expected)" }, true);
        }
        const bcPayload: Args = { target };
        if (typeof a.name === "string") bcPayload.name = a.name;
        if (typeof a.path === "string") bcPayload.path = a.path;
        let bcResult: Awaited<ReturnType<typeof submitTargeted>>;
        try {
          bcResult = await submitTargeted("script_bytecode", bcPayload, timeoutMs, client);
        } catch (e) {
          return textResult({ ...origBody, fallbackError: e instanceof Error ? e.message : String(e) }, true);
        }
        if (!bcResult.ok) {
          return textResult({ ...origBody, fallbackError: bcResult.error ?? "script_bytecode job failed" }, true);
        }
        const buf = bytecodeBufferFrom(bcResult.value);
        if (!buf) {
          return textResult({ ...origBody, fallbackError: "script_bytecode job returned no bytecode (chunks/base64/bytecode expected)" }, true);
        }
        const parsed = parseBytecode(new Uint8Array(buf));
        if (!parsed.ok) {
          return textResult({ ...origBody, fallbackError: (parsed.errors ?? []).join("; ") || "bytecode parse failed" }, true);
        }
        const constants: unknown[] = [...parsed.strings];
        for (const proto of parsed.protos) {
          for (const n of proto.constants.numbers) constants.push(n);
          for (const b of proto.constants.bools) if (b !== null) constants.push(b);
          if (constants.length >= 200) break;
        }
        return textResult({
          ok: true,
          source: null,
          fallback: {
            kind: "bytecode-constants",
            version: parsed.version ?? null,
            constants: constants.slice(0, 5000),
            note: `decompile failed: ${origError}; bytecode fallback (no source available)`,
          },
          decompileError: origError,
          ...(result.logs ? { logs: result.logs } : {}),
        });
      }
      cache.set(key, { value: result.value ?? null, logs: result.logs });
      return textResult({ ok: true, value: result.value ?? null, ...pagingOf(result.value), ...(result.logs ? { logs: result.logs } : {}) });
    } catch (e) { return routeErrorResult(e); }
  });

  // Shared host-capture path (host_screenshot body, extracted verbatim):
  // win32-blocked -> foreground/first Roblox window -> MCP image content.
  async function hostScreenshot(a: Args): Promise<ToolResult> {
    const blocked = win32Blocked();
    if (blocked) return blocked;
    try {
      let hwnd = typeof a.hwnd === "number" ? a.hwnd : undefined;
      if (hwnd === undefined || typeof a.pid === "number") {
        const clientsRaw = await hostList();
        const clients = (Array.isArray(clientsRaw) ? clientsRaw : []) as Record<string, unknown>[];
        let chosen: Record<string, unknown> | undefined;
        if (typeof a.pid === "number") chosen = clients.find((c) => c.pid === a.pid);
        else chosen = clients.find((c) => c.isForeground === true && typeof c.hwnd === "number" && (c.hwnd as number) > 0)
          ?? clients.find((c) => typeof c.hwnd === "number" && (c.hwnd as number) > 0);
        if (!chosen || typeof chosen.hwnd !== "number" || chosen.hwnd <= 0) {
          return textResult({
            ok: false,
            error: `no Roblox window found${typeof a.pid === "number" ? ` for pid ${a.pid}` : ""}; listRoblox results: ${JSON.stringify(clients)}`,
            code: "PROCESS_NOT_FOUND",
            clients,
          }, true);
        }
        hwnd = chosen.hwnd;
      }
      const shot = await hostCapture(hwnd, { maxWidth: typeof a.maxWidth === "number" ? a.maxWidth : undefined });
 // the MCP image block stays first (unchanged), and a second text
      // block carries the JSON value shape ({base64,width,height,viewport,...})
      // so screenshot_diff/automation can consume the capture without scraping
      // the image block. Fields absent on the host result are simply omitted.
      const srec = shot as unknown as Record<string, unknown>;
      const value: Record<string, unknown> = {
        base64: shot.dataBase64, dataBase64: shot.dataBase64,
        mimeType: shot.mimeType, width: shot.width, height: shot.height,
      };
      const meta: Record<string, unknown> = { ok: true, ...value, value };
      for (const k of ["captureMethod", "iconic", "blankSuspected", "windowRect", "clientRect", "virtualScreen", "viewportOffset", "sourceWidth", "sourceHeight", "clientRectOk"] as const) {
        if (srec[k] !== undefined) meta[k] = srec[k];
      }
      const viewport: Record<string, unknown> = {};
      if (typeof srec.sourceWidth === "number") viewport.width = srec.sourceWidth;
      if (typeof srec.sourceHeight === "number") viewport.height = srec.sourceHeight;
      if (typeof shot.width === "number" && viewport.width === undefined) viewport.sourceWidth = shot.width;
      if (typeof shot.height === "number" && viewport.height === undefined) viewport.sourceHeight = shot.height;
      if (srec.clientRect !== undefined) viewport.clientRect = srec.clientRect;
      if (srec.viewportOffset !== undefined) viewport.offset = srec.viewportOffset;
      meta.viewport = viewport;
      meta.id = `shot_${Date.now()}_${randomUUID().slice(0, 8)}`;
      return {
        content: [
          { type: "image", data: shot.dataBase64, mimeType: shot.mimeType },
          { type: "text", text: JSON.stringify(meta) },
        ],
      };
    } catch (e) { return hostErrorResult(e); }
  }

  regTool("screenshot", {
    description: "Capture a screenshot, executor-first with host fallback: if the capability scan shows a real capture API (screenshot/takescreenshot/takesscreenshot) it dispatches the executor screenshot job (job errors are returned as-is, never a silent host fallback) and reshapes the normalized loader result {base64,dataBase64,mimeType,width?,height?} like the host path: an image block plus a JSON text block {ok,base64,dataBase64,mimeType,width?,height?,value,source:\"executor\",id} so screenshot_diff consumers work unchanged; otherwise — including no scan/client or setclipboard-only (a clipboard write never selects the executor path) — it captures the foreground/first Roblox window via the host (win32).",
    inputSchema: { timeoutMs: num },
  }, async (a: Args) => {
    // Route by scan presence, mirroring gate() normalization (case-insensitive
    // keys, nil/undefined/"" values absent, via REQUIRED.screenshot).
    if (gate(REQUIRED["screenshot"] ?? [], bridge.getCapabilities()).ok) {
      const timeoutMs = typeof a.timeoutMs === "number" ? a.timeoutMs : 30_000;
      let r: Awaited<ReturnType<typeof submitTargeted>>;
      try { r = await submitTargeted("screenshot", {}, timeoutMs, clientOf(a)); }
      catch (e) { return routeErrorResult(e); }
      if (!r.ok) return textResult({ ok: false, error: r.error ?? "job failed", value: r.value ?? null, ...(r.logs ? { logs: r.logs } : {}) }, true);
      const rec = (r.value !== null && typeof r.value === "object" && !Array.isArray(r.value)) ? r.value as Record<string, unknown> : null;
      const b64 = rec && typeof rec.base64 === "string" && rec.base64 ? rec.base64
        : rec && typeof rec.dataBase64 === "string" && rec.dataBase64 ? rec.dataBase64 : null;
      if (!rec || rec.ok === false || !b64) {
        // Loader soft-failures ({ok:false,error}) and malformed values surface
        // as-is on the executor path; never fall back to the host capture.
        return textResult({ ok: false, error: rec && typeof rec.error === "string" ? rec.error : "screenshot job returned no image data", value: r.value ?? null, ...(r.logs ? { logs: r.logs } : {}) }, true);
      }
      const mimeType = typeof rec.mimeType === "string" && rec.mimeType ? rec.mimeType : "image/png";
      const dims: Record<string, unknown> = {
        ...(typeof rec.width === "number" ? { width: rec.width } : {}),
        ...(typeof rec.height === "number" ? { height: rec.height } : {}),
      };
      const value: Record<string, unknown> = {
        base64: b64, dataBase64: b64, mimeType, ...dims,
        ...(typeof rec.via === "string" ? { via: rec.via } : {}),
        ...(typeof rec.byteLength === "number" ? { byteLength: rec.byteLength } : {}),
      };
      const meta: Record<string, unknown> = {
        ok: true, base64: b64, dataBase64: b64, mimeType, ...dims, value,
        source: "executor", id: `shot_${Date.now()}_${randomUUID().slice(0, 8)}`,
      };
      return {
        content: [
          { type: "image", data: b64, mimeType },
          { type: "text", text: JSON.stringify(meta) },
        ],
      };
    }
    return hostScreenshot({});
  });

  regTool("click", {
    description: "Click at screen coordinates (requires VirtualInputManager/keypress/mouse* in scan).",
    inputSchema: { x: z.number(), y: z.number(), button: str, timeoutMs: num },
  }, async (a: Args) => jobTool("click", "click", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  regTool("key_press", {
    description: "Press a key (requires VirtualInputManager/keypress in scan).",
    inputSchema: { key: z.string(), timeoutMs: num },
  }, async (a: Args) => jobTool("key_press", "key_press", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  regTool("type_text", {
    description: "Type text (requires VirtualInputManager/keypress in scan).",
    inputSchema: { text: z.string(), intervalMs: num, timeoutMs: num },
  }, async (a: Args) => jobTool("type_text", "type_text", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  regTool("console_read", {
    description: "Read client console logs buffered by the loader. `since` is a monotonic seq cursor: a number (or numeric string) returns only entries with seq > since; an ISO-8601 timestamp is converted to the equivalent seq cursor by the loader; any other value is a typed invalid_argument (never silently ignored). MB-17: every entry carries the documented shared fields seq/level/message/at (at is an ISO-8601 timestamp aliased from the loader `time` field) plus the original loader fields (time/jobId kept), aligned with executor_status.recentLogs (level/message/at); response carries shapeVersion:1 and entryFields.",
    inputSchema: { limit: num, since: z.union([z.number(), z.string()]).optional(), timeoutMs: num, client: str },
  }, async (a: Args) => {
    const bad = limitInvalid("console_read", a.limit);
    if (bad) return bad;
 // accept seq numbers and ISO strings (schema previously stripped
    // strings); reject unparseable values typed BEFORE dispatch.
    if (a.since !== undefined) {
      if (typeof a.since === "number") {
        if (!Number.isFinite(a.since)) return errResult("console_read: since must be a finite seq number or ISO-8601 timestamp", "invalid_argument");
      } else if (typeof a.since === "string") {
        const s = a.since.trim();
        const numeric = /^-?\d+(\.\d+)?$/.test(s);
        const iso = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(s);
        if (!numeric && !iso) return errResult(`console_read: since must be a seq number or ISO-8601 timestamp (got "${s}")`, "invalid_argument");
      } else {
        return errResult("console_read: since must be a seq number or ISO-8601 timestamp", "invalid_argument");
      }
    }
    const res = await jobTool("console_read", "console_read", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined);
 // align entry fields with executor_status.recentLogs. Additive:
    // seq/level/message/at are always present; `at` aliases the loader `time`
    // ISO timestamp and every original loader field (time/jobId/...) is kept.
    try {
      const first = res.content[0];
      if (first && first.type === "text") {
        const body = JSON.parse(first.text) as Record<string, unknown>;
        const val = body.value;
        if (val !== null && typeof val === "object" && !Array.isArray(val)) {
          const rec = val as Record<string, unknown>;
          if (Array.isArray(rec.entries)) {
            const entries = (rec.entries as unknown[]).map((e) => {
              if (e === null || typeof e !== "object" || Array.isArray(e)) return e;
              const er = e as Record<string, unknown>;
              const at = typeof er.time === "string" && er.time.length > 0 ? er.time
                : typeof er.at === "string" && er.at.length > 0 ? er.at : null;
              const aligned: Record<string, unknown> = {
                seq: typeof er.seq === "number" ? er.seq : null,
                level: typeof er.level === "string" && er.level.length > 0 ? er.level : "log",
                message: er.message ?? er.msg ?? null,
                ...er,
              };
              if (at !== null) aligned.at = at;
              return aligned;
            });
            return textResult({
              ...body,
              value: { ...rec, entries },
              entryFields: ["seq", "level", "message", "at"],
              shapeVersion: 1,
            }, res.isError === true);
          }
        }
      }
    } catch { /* fall through: return raw job result */ }
    return res;
  });

  regTool("console_clear", {
    description: "Clear client console buffer in the loader.",
    inputSchema: { timeoutMs: num, client: str, confirm: z.boolean().optional() },
  }, async (a: Args) => jobTool("console_clear", "console_clear", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  regTool("snapshot_take", {
    description: "Take a snapshot (instance_tree) and cache it server-side by id for snapshot_diff. Repeat calls with same client+root/depth args are served from the result cache (cache:\"hit\"). MB-17: result carries the stable {ok,value,shapeVersion} shape (`value` mirrors `snapshot`) alongside the flat snapshotId/label/snapshot fields for backward compatibility.",
    inputSchema: { root: str, path: str, maxDepth: num, maxChildren: num, label: str, timeoutMs: num, client: str },
  }, async (a: Args) => {
    const g = gate([], bridge.getCapabilities());
    if (!g.ok) return errResult(g.message ?? "no scan");
    const timeoutMs = typeof a.timeoutMs === "number" ? a.timeoutMs : 30_000;
    const client = clientOf(a);
    const payload = stripTimeout(a);
 // forward canonical loader key depth (from maxDepth) and keep
    // maxChildren so the snapshot is actually bounded and rooted at root/path.
    if (typeof a.maxDepth === "number") { payload.depth = a.maxDepth; delete payload.maxDepth; }
    // Cache key uses REQUEST args only (documented): effective client + root/path/maxDepth/maxChildren.
    // (placeId/result-meta are intentionally not used; label/timeoutMs excluded.)
    const key = cacheKeyFor("snapshot", effectiveClientKey(a), {
      root: a.root ?? null, path: a.path ?? null,
      maxDepth: a.maxDepth ?? null, maxChildren: a.maxChildren ?? null,
    }, scanVersionOfClient(a));
    const hit = cache.get(key) as { value?: unknown } | undefined;
    if (hit !== undefined) {
      const id = `snap_${Date.now()}_${randomUUID().slice(0, 8)}`;
      snapshots.set(id, hit.value ?? null);
      snapshotOrder.push(id);
      return textResult({ ok: true, shapeVersion: 1, snapshotId: id, label: a.label ?? null, snapshot: hit.value ?? null, value: hit.value ?? null, ...treeEcho(hit.value), cache: "hit" });
    }
    try {
      const result = await submitTargeted("snapshot_take", payload, timeoutMs, client);
      if (!result.ok) return textResult({ ok: false, error: result.error ?? "snapshot failed", value: result.value }, true);
      cache.set(key, { value: result.value ?? null }, { ttlMs: SNAPSHOT_CACHE_TTL_MS });
      const id = `snap_${Date.now()}_${randomUUID().slice(0, 8)}`;
      snapshots.set(id, result.value ?? null);
      snapshotOrder.push(id);
      return textResult({ ok: true, shapeVersion: 1, snapshotId: id, label: a.label ?? null, snapshot: result.value ?? null, value: result.value ?? null, ...treeEcho(result.value) });
    } catch (e) { return routeErrorResult(e); }
  });

  regTool("snapshot_diff", {
    description: "Diff two cached snapshots with a generic JSON diff. Both fromId/idA/a and toId/idB/b are REQUIRED (MB-50: no implicit 'newest vs previous' anymore; a missing id returns a typed invalid_argument listing known snapshot ids so a stale id can never silently diff against the wrong snapshot). Changes keep their JSON path and also carry `instancePath` (named game/Workspace/... path resolved from the instance_tree tree, with [i] indices resolved to sibling Name values) when the snapshot has children/name/className shape.",
    inputSchema: { idA: str, idB: str, fromId: str, toId: str, a: str, b: str },
  }, async (a: Args) => {
    const idB = pick(a, ["toId", "idB", "b"]);
    const idA = pick(a, ["fromId", "idA", "a"]);
    const known = snapshotOrder.slice();
    const missing: string[] = [];
    if (!idA) missing.push("from (idA/fromId/a)");
    if (!idB) missing.push("to (idB/toId/b)");
    if (missing.length > 0) {
      return textResult({
        ok: false, error: `snapshot_diff: missing snapshot id: ${missing.join(", ")} is required (no implicit latest/previous); known snapshots: [${known.join(", ")}]`,
        code: "invalid_argument", missing, known,
      }, true);
    }
    const unknownIds: Array<{ role: string; id: string }> = [];
    if (!snapshots.has(idA!)) unknownIds.push({ role: "from", id: idA! });
    if (!snapshots.has(idB!)) unknownIds.push({ role: "to", id: idB! });
    if (unknownIds.length > 0) {
      return textResult({
        ok: false, error: `snapshot_diff: unknown snapshot id(s): ${unknownIds.map((u) => `${u.role}=${u.id}`).join(", ")}; known snapshots: [${known.join(", ")}]`,
        code: "not_found", fromId: idA, toId: idB, unknownIds, known,
      }, true);
    }
    const changes = diffJson(snapshots.get(idA!), snapshots.get(idB!));
    for (const ch of changes) {
      const ip = resolveSnapshotInstancePath(snapshots.get(idA!), snapshots.get(idB!), ch);
      if (ip) ch.instancePath = ip;
    }
    return textResult({
      ok: true, shapeVersion: 1,
      fromId: idA, toId: idB, changeCount: changes.length, changes,
      value: { fromId: idA, toId: idB, changeCount: changes.length, changes },
    });
  });

  regTool("wait_for", {
    description: "Ask the loader to wait until a condition holds, up to timeoutMs (loader long-polls until satisfied or throws a timeout error). Accepted condition shapes (MB-37): {predicate} or {code} (Luau expression string, loadstring'd and polled), {condition} (string expression, or table {path?, code?/predicate?}), or {path} (waits until the instance path resolves; optional path metadata in the result). Returns the loader result {matched:true, mode:\"path\"|\"predicate\", elapsedMs, path?, name?, class?, value?}.",
    inputSchema: { predicate: str, path: str, code: str, condition: str, description: str, timeoutMs: num, pollIntervalMs: num, client: str },
  }, async (a: Args) => {
    const hasCondition = [a.predicate, a.path, a.code, a.condition].some((v) =>
      (typeof v === "string" && v.trim().length > 0)
      || (v !== null && typeof v === "object" && !Array.isArray(v) && (typeof (v as Record<string, unknown>).path === "string" || typeof (v as Record<string, unknown>).code === "string" || typeof (v as Record<string, unknown>).predicate === "string")));
    if (!hasCondition) {
      return textResult({ ok: false, error: "wait_for requires predicate, path, or code (non-empty string)", code: "invalid_argument" }, true);
    }
    const inner = typeof a.timeoutMs === "number" ? a.timeoutMs : 30_000;
    return jobTool("wait_for", "wait_for", a, inner + 5_000);
  });

  regTool("game_notes_save", {
    description: "Save a note keyed by placeId (server-side, persisted best-effort to ./game-notes.json).",
    inputSchema: { placeId: z.union([z.string(), z.number()]), gameName: str, note: str, content: str, notes: str, title: str },
  }, async (a: Args) => {
    const key = String(a.placeId ?? "");
    if (!key) return errResult("placeId is required");
    const text = pick(a, ["note", "content", "notes", "title"]) ?? "";
    const rec: Note = { placeId: key, gameName: typeof a.gameName === "string" ? a.gameName : undefined, note: text, updatedAt: new Date().toISOString() };
    notes.set(key, rec);
    persistNotes(notes);
    return textResult({ ok: true, saved: rec });
  });

  regTool("game_notes_get", {
    description: "Get a saved note by placeId.",
    inputSchema: { placeId: z.union([z.string(), z.number()]) },
  }, async (a: Args) => {
    const key = String(a.placeId ?? "");
    if (key === "") return errResult("game_notes_get: missing placeId", "invalid_argument");
    const rec = notes.get(key);
    if (!rec) return errResult(`no note for placeId ${key}`, "not_found");
    return textResult({ ok: true, note: rec });
  });

  regTool("game_notes_search", {
    description: "Search saved notes by text (placeId, gameName, note).",
    inputSchema: { query: z.string() },
  }, async (a: Args) => {
    const q = String(a.query ?? "").toLowerCase();
    const hits = [...notes.values()].filter((n) => `${n.placeId} ${n.gameName ?? ""} ${n.note}`.toLowerCase().includes(q));
    return textResult({ ok: true, count: hits.length, notes: hits });
  });

  // ---------------------------------------------------------------------------
  // Host tools (win32-gated; single-action boundary in host/windows.ts)
  // ---------------------------------------------------------------------------

  regTool("host_list_roblox", {
    description: "List running RobloxPlayerBeta processes and their game windows (Windows only).",
    inputSchema: {},
  }, async () => {
      const blocked = win32Blocked();
      if (blocked) return blocked;
      try {
        const clients = await hostList();
        return textResult({ ok: true, clients });
      } catch (e) { return hostErrorResult(e); }
    });

  regTool("host_focus_roblox", {
    description: "Bring a Roblox window to the foreground by pid or hwnd (Windows only).",
    inputSchema: { pid: num, hwnd: num },
  }, async (a: Args) => {
      if (a.hwnd === undefined && a.pid === undefined) return errResult("host_focus_roblox requires pid or hwnd");
      const target: FocusTarget = typeof a.hwnd === "number" ? { hwnd: a.hwnd } : { pid: a.pid as number };
      return hostCall(() => hostFocusFn(target));
    });

  regTool("host_restart_roblox", {
    description: "Gracefully restart a Roblox client by pid, relaunching the same exePath (Windows only).",
    inputSchema: { pid: z.number(), waitMs: num, force: z.boolean().optional(), confirm: z.boolean().optional() },
  }, async (a: Args) => hostCall(() => hostRestartFn(a.pid as number, {
      waitMs: typeof a.waitMs === "number" ? a.waitMs : undefined,
      force: a.force === true,
    })));

  regTool("host_launch_uri", {
    description: "Launch a roblox:// or roblox-player: URI via the shell handler (scheme validated by windows.launchUri; Windows only).",
    inputSchema: { uri: z.string(), confirm: z.boolean().optional() },
  }, async (a: Args) => hostCall(() => hostLaunch(a.uri as string)));

  regTool("host_screenshot", {
    description: "Capture a Roblox window as an MCP image (Windows only). Workaround when the executor screenshot API is missing; if no window is found, returns an error listing host_list_roblox results.",
    inputSchema: { pid: num, hwnd: num, maxWidth: num },
  }, async (a: Args) => hostScreenshot(a));

  regTool("host_video_capture", {
    description: "Capture a bounded series of PrintWindow PNG frames from a Roblox window (Windows only; duration/fps/maxFrames are clamped by captureVideo). Returns JSON {frames:[{dataBase64,width,height}], frameCount, fps, durationMs, truncated} as tool-result text (no multi-image content blocks). Provide pid or hwnd; when neither is given, the foreground/first Roblox window from host_list_roblox is used.",
    inputSchema: { pid: num, hwnd: num, durationMs: num, fps: num, maxFrames: num, maxWidth: num },
  }, async (a: Args) => {
      const blocked = win32Blocked();
      if (blocked) return blocked;
      try {
        const opts: { pid?: number; hwnd?: number; durationMs?: number; fps?: number; maxFrames?: number; maxWidth?: number } = {};
        if (typeof a.durationMs === "number") opts.durationMs = a.durationMs;
        if (typeof a.fps === "number") opts.fps = a.fps;
        if (typeof a.maxFrames === "number") opts.maxFrames = a.maxFrames;
        if (typeof a.maxWidth === "number") opts.maxWidth = a.maxWidth;
        if (typeof a.hwnd === "number") opts.hwnd = a.hwnd;
        else if (typeof a.pid === "number") opts.pid = a.pid;
        else {
          const clientsRaw = await hostList();
          const clients = (Array.isArray(clientsRaw) ? clientsRaw : []) as Record<string, unknown>[];
          const chosen = clients.find((c) => c.isForeground === true && typeof c.hwnd === "number" && (c.hwnd as number) > 0)
            ?? clients.find((c) => typeof c.hwnd === "number" && (c.hwnd as number) > 0);
          if (!chosen || typeof chosen.hwnd !== "number" || chosen.hwnd <= 0) {
            return textResult({
              ok: false,
              error: `no Roblox window found; listRoblox results: ${JSON.stringify(clients)}`,
              code: "PROCESS_NOT_FOUND",
              clients,
            }, true);
          }
          opts.hwnd = chosen.hwnd;
        }
        const video = await hostVideo(opts);
        const obj = spreadValue(video);
        const frames = Array.isArray(obj.frames) ? obj.frames : [];
        return textResult({
          ok: true,
          ...obj,
          frames,
          frameCount: typeof obj.frameCount === "number" ? obj.frameCount : frames.length,
          fps: typeof obj.fps === "number" ? obj.fps : null,
          durationMs: typeof obj.durationMs === "number" ? obj.durationMs : null,
          truncated: obj.truncated === true,
        });
      } catch (e) { return hostErrorResult(e); }
    });

  regTool("host_click", {
    description: "One click at absolute screen coordinates (Windows only). MB-04: refuses with ok:false code NOT_FOREGROUND (and the foreground window echo) without sending input unless the Roblox window (optional pid/hwnd, else foreground/first) is the foreground window. Success includes deliveryVerified:false (SendInput queueing is verified; Roblox processing is not observable from the host).",
    inputSchema: { x: z.number(), y: z.number(), button: z.enum(["left", "right", "middle"]).optional(), pid: num, hwnd: num },
  }, async (a: Args) => hostCall(() => hostClickFn({
      x: a.x as number, y: a.y as number,
      button: (a.button as "left" | "right" | "middle" | undefined) ?? "left",
      ...(typeof a.hwnd === "number" ? { hwnd: a.hwnd } : typeof a.pid === "number" ? { pid: a.pid } : {}),
    })));

  regTool("host_key", {
    description: "One key tap by name (or vk code) in the focused window (Windows only). MB-04: refuses with ok:false code NOT_FOREGROUND unless the Roblox window (optional pid/hwnd, else foreground/first) is foreground; success carries deliveryVerified:false.",
    inputSchema: { key: str, vk: num, pid: num, hwnd: num },
  }, async (a: Args) => {
      if (typeof a.key !== "string" && typeof a.vk !== "number") return errResult("host_key requires key (or vk)");
      return hostCall(() => hostKeyFn({
        key: typeof a.key === "string" ? a.key : undefined,
        vk: typeof a.vk === "number" ? a.vk : undefined,
        ...(typeof a.hwnd === "number" ? { hwnd: a.hwnd } : typeof a.pid === "number" ? { pid: a.pid } : {}),
      }));
    });

  regTool("host_type", {
    description: "Type text into the focused control as one action (Windows only). MB-04: refuses with ok:false code NOT_FOREGROUND unless the Roblox window (optional pid/hwnd, else foreground/first) is foreground; success carries deliveryVerified:false.",
    inputSchema: { text: z.string(), pid: num, hwnd: num },
  }, async (a: Args) => hostCall(() => hostTypeFn({
      text: a.text as string,
      ...(typeof a.hwnd === "number" ? { hwnd: a.hwnd } : typeof a.pid === "number" ? { pid: a.pid } : {}),
    })));

  // ---------------------------------------------------------------------------
  // Roblox web tools (ungated; unauthenticated public API, no cookies sent)
  // ---------------------------------------------------------------------------

  regTool("roblox_place_info", {
    description: "Place/universe info via the public Roblox web API (no auth, no gate).",
    inputSchema: { placeId: z.union([z.string(), z.number()]) },
  }, async (a: Args) => {
      try {
        const info = await webPlaceInfo(Number(a.placeId));
        return textResult({ ok: true, placeId: Number(a.placeId), ...spreadValue(info) });
      } catch (e) { return errResult(e instanceof Error ? e.message : String(e)); }
    });

  regTool("roblox_servers", {
    description: "One page of public servers for a place (rate-limited upstream: 3 req/min, TTL-cached).",
    inputSchema: { placeId: z.union([z.string(), z.number()]), sortOrder: z.enum(["Asc", "Desc"]).optional(), limit: num, cursor: str },
  }, async (a: Args) => {
      try {
        const opts = {
          sortOrder: (a.sortOrder as "Asc" | "Desc" | undefined) ?? "Desc",
          limit: typeof a.limit === "number" ? a.limit : undefined,
          cursor: typeof a.cursor === "string" ? a.cursor : null,
        };
        if (deps.web?.serversPage || !deps.web?.servers) {
          const rawPage = await webServersPage(Number(a.placeId), opts);
          const page = spreadValue(rawPage);
          const servers = Array.isArray(page.servers) ? page.servers : [];
 // echo the effective limit bookkeeping instead of silently
          // clamping limit (5 -> 10) with no field explaining the change.
          const requested = typeof page.limitRequested === "number" || page.limitRequested === null
            ? page.limitRequested as number | null
            : (typeof a.limit === "number" ? a.limit : null);
          const effective = typeof page.effectiveLimit === "number" ? page.effectiveLimit : servers.length;
          const clamped = typeof page.limitClamped === "boolean" ? page.limitClamped : (requested !== null && effective !== requested);
          const defaulted = typeof page.limitDefaulted === "boolean" ? page.limitDefaulted : requested === null;
          return textResult({
            ok: true, placeId: Number(a.placeId), servers,
            previousPageCursor: page.previousPageCursor ?? null, nextPageCursor: page.nextPageCursor ?? null,
            limitRequested: requested, effectiveLimit: effective, limitClamped: clamped, limitDefaulted: defaulted,
          });
        }
        const servers = await webServers(Number(a.placeId), opts);
        const arr = Array.isArray(servers) ? servers : (spreadValue(servers).servers ?? []);
        return textResult({ ok: true, placeId: Number(a.placeId), servers: arr, previousPageCursor: null, nextPageCursor: null });
      } catch (e) { return errResult(e instanceof Error ? e.message : String(e)); }
    });

  regTool("roblox_search_games", {
    description: "Omni-search public games by keyword (no auth, no gate).",
    inputSchema: { keyword: z.string(), limit: num },
  }, async (a: Args) => {
      try {
        const results = await webSearch(a.keyword as string, { limit: typeof a.limit === "number" ? a.limit : undefined });
        return textResult({ ok: true, keyword: a.keyword, results });
      } catch (e) { return errResult(e instanceof Error ? e.message : String(e)); }
    });

  regTool("roblox_server_pick", {
    description: "Rank public servers for a place deterministically; returns candidates, best, and reasoning.",
    inputSchema: {
      placeId: z.union([z.string(), z.number()]),
      prefer: z.object({
        minPlayers: z.number().optional(),
        maxPlayers: z.number().optional(),
        sortBy: str,
      }).optional(),
      limit: num,
      sortOrder: z.enum(["Asc", "Desc"]).optional(),
    },
  }, async (a: Args) => {
      try {
        const preferRaw = (a.prefer && typeof a.prefer === "object") ? a.prefer as Record<string, unknown> : undefined;
        const prefer: PickPreference | undefined = preferRaw ? {
          minPlayers: typeof preferRaw.minPlayers === "number" ? preferRaw.minPlayers : undefined,
          maxPlayers: typeof preferRaw.maxPlayers === "number" ? preferRaw.maxPlayers : undefined,
          sortBy: typeof preferRaw.sortBy === "string" ? preferRaw.sortBy : undefined,
        } : undefined;
        const picked = await webPick(Number(a.placeId), {
          prefer,
          limit: typeof a.limit === "number" ? a.limit : undefined,
          sortOrder: a.sortOrder as "Asc" | "Desc" | undefined,
        });
        return textResult({ ok: true, ...spreadValue(picked) });
      } catch (e) { return errResult(e instanceof Error ? e.message : String(e)); }
    });

 // synthesize a ChartsPage from a bare rows override (test fakes /
  // legacy clients) matching robloxWeb.chartsPage default cap + clamp echoes.
  function synthChartsPage(rows: unknown[], sort: string | undefined, requested: number | null): Record<string, unknown> {
    const totalCount = rows.length;
    let effectiveLimit: number;
    let limitClamped = false;
    let limitDefaulted = false;
    if (requested === null) { limitDefaulted = true; effectiveLimit = 20; }
    else if (requested <= 0) effectiveLimit = totalCount;
    else if (requested > 100) { effectiveLimit = 100; limitClamped = true; }
    else effectiveLimit = requested;
    const charts = totalCount > effectiveLimit ? rows.slice(0, effectiveLimit) : rows;
    return {
      charts, totalCount, truncated: totalCount > charts.length,
      effectiveSort: sort ?? "top-trending",
      limitRequested: requested, effectiveLimit, limitClamped, limitDefaulted,
    };
  }
  regTool("roblox_charts", {
    description: "Explore-sort charts/discovery rows via the public Roblox web API (no auth, no client; sort defaults to top-trending). MB-33: results are capped by default at 20 rows (limit clamps 1..100) and the response always echoes effectiveSort, limitRequested/effectiveLimit/limitClamped/limitDefaulted, totalCount and truncated so a capped page is never silent.",
    inputSchema: { sort: str, sortId: str, limit: num },
  }, async (a: Args) => {
      try {
        const sort = (typeof a.sort === "string" && a.sort.length > 0 ? a.sort : typeof a.sortId === "string" && a.sortId.length > 0 ? a.sortId : undefined);
        const requested = typeof a.limit === "number" && Number.isFinite(a.limit) ? Math.floor(a.limit) : null;
        const opts = { ...(sort !== undefined ? { sort, sortId: sort } : {}), ...(requested !== null ? { limit: requested } : {}) };
        let page: Record<string, unknown>;
        if (typeof deps.web?.getChartsPage === "function") {
 // prefer the full page from the web client (totalCount, effectiveSort,
          // limit echoes) over a bare rows array.
          const p = await deps.web.getChartsPage(opts);
          page = spreadValue(p);
          if (!Array.isArray(page.charts) && Array.isArray(p)) {
            const rows = p as unknown[];
            page = synthChartsPage(rows, sort, requested);
          }
        } else {
          const raw = await webGetCharts(opts);
          if (raw !== null && typeof raw === "object" && !Array.isArray(raw)
            && (Array.isArray((raw as Record<string, unknown>).charts) || typeof (raw as Record<string, unknown>).totalCount === "number")) {
            page = raw as Record<string, unknown>;
          } else {
            page = synthChartsPage(Array.isArray(raw) ? raw : [], sort, requested);
          }
        }
        const echo: Record<string, unknown> = {};
        for (const k of ["limitRequested", "effectiveLimit", "limitClamped", "limitDefaulted", "effectiveSort", "totalCount", "truncated", "limit"] as const) {
          if (page[k] !== undefined) echo[k] = page[k];
        }
        const charts = Array.isArray(page.charts) ? page.charts : Array.isArray(page.results) ? page.results : [];
        const totalCount = typeof page.totalCount === "number" ? page.totalCount
          : typeof page.total === "number" ? page.total : charts.length;
        return textResult({
          ok: true, sort: sort ?? null,
          effectiveSort: typeof page.effectiveSort === "string" ? page.effectiveSort : sort ?? "top-trending",
          limitRequested: page.limitRequested !== undefined ? page.limitRequested : requested,
          effectiveLimit: page.effectiveLimit ?? null,
          limitClamped: page.limitClamped === true,
          limitDefaulted: page.limitDefaulted === true,
          charts, results: charts, count: charts.length,
          totalCount,
          truncated: page.truncated === true || totalCount > charts.length,
          ...echo,
        });
      } catch (e) { return errResult(e instanceof Error ? e.message : String(e)); }
    });

  regTool("asset_info", {
    description: "Public asset/product info for an assetId (or placeId, same economy endpoint) via the unauthenticated Roblox web API; no client needed.",
    inputSchema: { assetId: z.union([z.string(), z.number()]).optional(), placeId: z.union([z.string(), z.number()]).optional() },
  }, async (a: Args) => {
      const idRaw = a.assetId ?? a.placeId;
      const id = typeof idRaw === "string" ? Number(idRaw) : typeof idRaw === "number" ? idRaw : NaN;
      if (!Number.isSafeInteger(id) || id <= 0) return errResult("asset_info requires assetId or placeId (positive integer)", "invalid_argument");
      const isPlace = a.assetId === undefined;
      try {
        const info = await webAssetInfo(id);
 // the economy endpoint is shared by assets and places; never
        // fabricate a placeId when the caller asked by assetId.
        return textResult({ ok: true, assetId: id, ...(isPlace ? { placeId: id } : {}), ...spreadValue(info) });
      } catch (e) { return errResult(e instanceof Error ? e.message : String(e)); }
    });

  regTool("executor_compat", {
    description: "Executor compatibility lookup over the local researched dataset (server-side, no client/network): no args returns summary+full list; name returns one entry (case-insensitive exact); capability substring-searches features/apiGroups.",
    inputSchema: { name: str, capability: str },
  }, async (a: Args) => {
      try {
        // A-L1: the dataset is a static, locally researched catalog. State
        // that scope on every response so a lookup is never mistaken for live
        // certification against a running executor.
        const scope = "local researched dataset (static catalog lookup, not live certification)";
        const caveat = "Compatibility data is a locally researched static catalog; it is a lookup, not a live certification that an executor supports an API.";
        if (typeof a.name === "string" && a.name.length > 0) {
          const entry = compatFor(a.name);
          if (!entry) return textResult({ ok: false, error: `no executor named "${a.name}" in compat dataset`, code: "not_found", name: a.name, scope, caveat, summary: compatSummary() }, true);
          return textResult({ ok: true, ...entry, entry, executor: entry, scope, caveat });
        }
        if (typeof a.capability === "string" && a.capability.length > 0) {
          const executors = executorsWithCapability(a.capability);
          return textResult({ ok: true, capability: a.capability, executors, matches: executors, results: executors, count: executors.length, scope, caveat, summary: compatSummary() });
        }
        const executors = listExecutors();
        return textResult({ ok: true, summary: compatSummary(), executors, count: executors.length, scope, caveat });
      } catch (e) { return errResult(e instanceof Error ? e.message : String(e)); }
    });

  regTool("roblox_join_server", {
    description: "Join a place/server: build a roblox:// deeplink (or use a caller-supplied uri/shareLink) and launch it on this host. shareLink is resolved via robloxWeb resolveJoinInput (opaque /share codes pass verbatim; verified flag passes through honestly, placeId not derivable from opaque codes).",
    inputSchema: { placeId: z.union([z.string(), z.number()]).optional(), gameInstanceId: str, launchData: str, uri: str, shareLink: str, confirm: z.boolean().optional() },
  }, async (a: Args) => {
      let uri: string;
      let verified = false;
      let notes = "";
      let format: string | undefined;
      if (typeof a.shareLink === "string" && a.shareLink.length > 0) {
        try {
          const resolved = resolveJoin({ uri: a.shareLink });
          uri = resolved.uri; verified = resolved.verified; notes = resolved.notes;
        } catch (e) { return errResult(e instanceof Error ? e.message : String(e), "invalid_argument"); }
      } else if (typeof a.uri === "string" && a.uri.length > 0) {
        uri = a.uri;
        notes = "Caller-supplied uri launched as-is; verified:false (not built or launch-verified by buildDeepLink).";
      } else {
        try {
          const built = buildLink({
            placeId: Number(a.placeId),
            gameInstanceId: typeof a.gameInstanceId === "string" ? a.gameInstanceId : undefined,
            launchData: typeof a.launchData === "string" ? a.launchData : undefined,
          });
          uri = built.uri; verified = built.verified; notes = built.notes; format = built.format;
        } catch (e) { return errResult(e instanceof Error ? e.message : String(e)); }
      }
      const blocked = win32Blocked();
      if (blocked) {
        return textResult({ ok: false, error: `roblox_join_server requires win32 to launch; current platform is ${platform}`, code: "UNSUPPORTED_PLATFORM", platform, uri, verified, notes, launched: false }, true);
      }
      try {
        await hostLaunch(uri);
        return textResult({ ok: true, uri, verified, notes, ...(format ? { format } : {}), launched: true });
      } catch (e) {
        if (isHostError(e) || e instanceof HostError) {
          return textResult({ ok: false, error: e.message, code: (e as HostError).code, uri, verified, notes, launched: false }, true);
        }
        return textResult({ ok: false, error: e instanceof Error ? e.message : String(e), uri, verified, notes, launched: false }, true);
      }
    });

  // ---------------------------------------------------------------------------
  // Loader jobs: game_info / teleport / server_hop / hook-free spy poll
  // ---------------------------------------------------------------------------

  regTool("game_info", {
    description: "Read-only game/player/camera summary from the loader (no capability gate).",
    inputSchema: { timeoutMs: num, client: str },
  }, async (a: Args) => dispatch("game_info", {}, { timeoutMs: typeof a.timeoutMs === "number" ? a.timeoutMs : 30_000, client: clientOf(a) }));

  regTool("teleport_to_place", {
    description: "Teleport the local player to a place via the loader (scan required, like other loader jobs). On success the tree/snapshot result cache is cleared.",
    inputSchema: { placeId: z.union([z.string(), z.number()]), launchData: str, timeoutMs: num, client: str, confirm: z.boolean().optional() },
  }, async (a: Args) => {
    const result = await jobTool("teleport_to_place", "teleport_to_place", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined);
    if (result.isError !== true) clearTreeSnapshotCache();
    return result;
  });

  regTool("server_hop", {
    description: "Teleport to a specific server instance (placeId + jobId) via the loader. On success the tree/snapshot result cache is cleared.",
    inputSchema: { placeId: z.union([z.string(), z.number()]), jobId: z.string(), timeoutMs: num, client: str, confirm: z.boolean().optional() },
  }, async (a: Args) => {
    const result = await jobTool("server_hop", "server_hop", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined);
    if (result.isError !== true) clearTreeSnapshotCache();
    return result;
  });

  regTool("remote_spy_poll", {
    description: "Hook-free remote-spy fallback: sample instance-tree signatures over a bounded window (windowMs clamp 0..30000, intervalMs clamp 25..5000, maxSamples clamp 1..100) with NO hooks installed and no gate. It only reports the shared spy session state (hooked/active/mode/filter/methods) consistently with remote_spy_start/remote_events (MB-38); signatures infer activity, not arguments. No remote_spy_status tool exists: use this or remote_events for state.",
    inputSchema: { windowMs: num, intervalMs: num, maxSamples: num, timeoutMs: num, client: str },
  }, async (a: Args) => {
      const windowMs = typeof a.windowMs === "number" ? a.windowMs : 3000;
      const timeoutMs = typeof a.timeoutMs === "number" ? a.timeoutMs : Math.max(30_000, windowMs + 15_000);
      return dispatch("remote_spy_poll", stripTimeout(a), { timeoutMs, client: clientOf(a) });
    });

  // ---------------------------------------------------------------------------
  // DISCOVER tools: script_analyze / bytecode_constants / game_profile
  // ---------------------------------------------------------------------------

  regTool("script_analyze", {
    description: "Analyze Luau source server-side (strings, urls, remote names, numbers, requires). Pass source to analyze directly with no client round-trip; otherwise decompiles path/name first (decompile/getscriptbytecode gate). Decompile failures are typed (errorCategory decompile_failed), never analyzed as source. Additive source stats (sourceChars/totalLength/truncated/offset/nextOffset) disclose when only a paged slice was analyzed. decode:true also tries to decode obfuscated string candidates.",
    inputSchema: { path: str, name: str, script: str, instancePath: str, target: str, source: str, decode: z.boolean().optional(), maxChars: num, timeoutMs: num, client: str },
  }, async (a: Args) => {
    const opts = {
      ...(a.decode === true ? { decode: true } : {}),
      ...(typeof a.maxChars === "number" ? { maxChars: a.maxChars } : {}),
    };
    if (typeof a.source === "string") {
      const analysis = analyzeSource(a.source, opts);
      return textResult({ ok: true, source: "arg", analysis, ...analysis, sourceChars: a.source.length, totalLength: a.source.length, truncated: false });
    }
    const outcome = await decompileSource("script_analyze", a);
    if (!outcome.ok) return outcome.result;
    const analysis = analyzeSource(outcome.source, opts);
    return textResult({
      ok: true, source: "client", analysis, ...analysis,
      ...(typeof outcome.meta.name === "string" ? { name: outcome.meta.name } : {}),
      ...(typeof outcome.meta.path === "string" ? { path: outcome.meta.path } : {}),
      ...sourceStatsOf(outcome.meta, outcome.source.length),
    });
  });

  regTool("bytecode_constants", {
    description: "Fetch a script's bytecode from the client (script_bytecode job, requires getscriptbytecode) and parse it server-side; returns string/number constants, protos, and totals. Never executes the script.",
    inputSchema: { path: str, name: str, script: str, instancePath: str, target: str, timeoutMs: num, client: str },
  }, async (a: Args) => {
    const g = gate(REQUIRED["bytecode_constants"] ?? [], bridge.getCapabilities(), { toolName: "bytecode_constants", clientKey: bridge.clientStatus().clientKey });
    if (!g.ok) return errResult(g.message ?? "capability gate blocked dispatch", "capability_gate_blocked");
    const target = a.target ?? a.path ?? a.name ?? a.script ?? a.instancePath;
    if (!((typeof target === "string" && target.length > 0) || typeof target === "number")) {
      return errResult("bytecode_constants: missing target (path, name, script, or instancePath expected)");
    }
    const payload: Args = { target };
    if (typeof a.name === "string") payload.name = a.name;
    if (typeof a.path === "string") payload.path = a.path;
    const timeoutMs = typeof a.timeoutMs === "number" ? a.timeoutMs : 30_000;
    let r: Awaited<ReturnType<typeof submitTargeted>>;
    try {
      r = await submitTargeted("script_bytecode", payload, timeoutMs, clientOf(a));
    } catch (e) { return routeErrorResult(e); }
    if (!r.ok) return textResult({ ok: false, error: r.error ?? "job failed", value: r.value ?? null, logs: r.logs }, true);
    const value = r.value;
    const rec = (value !== null && typeof value === "object" && !Array.isArray(value)) ? value as Record<string, unknown> : null;
    let buf: Buffer | null = null;
    let encoding = "unknown";
    if (rec && Array.isArray(rec.chunks)) {
      buf = Buffer.concat(rec.chunks.map((c) => Buffer.from(String(c), "latin1")));
      encoding = "latin1-chunks";
    } else if (rec && typeof (rec.bytecodeBase64 ?? rec.base64) === "string") {
      buf = Buffer.from(String(rec.bytecodeBase64 ?? rec.base64), "base64");
      encoding = "base64";
    } else if (rec && typeof rec.bytecode === "string") {
      buf = Buffer.from(rec.bytecode, "latin1");
      encoding = "latin1-string";
    } else if (typeof value === "string") {
      buf = Buffer.from(value, "latin1");
      encoding = "latin1-string";
    } else if (rec && Array.isArray(rec.bytes)) {
      buf = Buffer.from(rec.bytes.map((b) => Number(b) & 0xff));
      encoding = "bytes";
    }
    if (!buf) {
      return textResult({ ok: false, error: "bytecode_constants: script_bytecode job returned no bytecode (chunks/base64/bytecode expected)", value: value ?? null }, true);
    }
    const parsed = parseBytecode(new Uint8Array(buf));
    // Partial parse (some strings recovered, parser still flagged errors):
    // return the recovered constants as ok:true with partial:true instead of
    // an error envelope, so callers do not mistake usable data for failure.
    const partial = !parsed.ok && Array.isArray(parsed.strings) && parsed.strings.length > 0;
    return textResult({
      ok: parsed.ok || partial,
      ...(partial ? { partial: true } : {}),
      encoding,
      byteLength: typeof rec?.byteLength === "number" ? rec.byteLength : buf.length,
      ...(typeof rec?.name === "string" ? { name: rec.name } : {}),
      ...(typeof rec?.path === "string" ? { path: rec.path } : {}),
      ...(typeof rec?.truncated === "boolean" ? { truncated: rec.truncated } : {}),
      bytecode: parsed,
      constants: { strings: parsed.strings, protos: parsed.protos },
      strings: parsed.strings,
      protos: parsed.protos,
      totals: parsed.totals,
      errors: parsed.errors,
      warnings: parsed.warnings,
    }, !parsed.ok && !partial);
  });

  regTool("bytecode_disasm", {
    description: "Fetch a script's bytecode from the client (script_bytecode job, requires getscriptbytecode) and disassemble it server-side with the pure-TS Luau parser (per-proto instruction rows, capped by maxInstructionsPerProto). Never executes the script.",
    inputSchema: { path: str, name: str, script: str, instancePath: str, target: str, maxInstructionsPerProto: num, timeoutMs: num, client: str },
  }, async (a: Args) => {
    const g = gate(REQUIRED["bytecode_disasm"] ?? [], bridge.getCapabilities(), { toolName: "bytecode_disasm", clientKey: bridge.clientStatus().clientKey });
    if (!g.ok) return errResult(g.message ?? "capability gate blocked dispatch", "capability_gate_blocked");
    const target = a.target ?? a.path ?? a.name ?? a.script ?? a.instancePath;
    if (!((typeof target === "string" && target.length > 0) || typeof target === "number")) {
      return errResult("bytecode_disasm: missing target (path, name, script, or instancePath expected)");
    }
    const payload: Args = { target };
    if (typeof a.name === "string") payload.name = a.name;
    if (typeof a.path === "string") payload.path = a.path;
    const timeoutMs = typeof a.timeoutMs === "number" ? a.timeoutMs : 30_000;
    let r: Awaited<ReturnType<typeof submitTargeted>>;
    try {
      r = await submitTargeted("script_bytecode", payload, timeoutMs, clientOf(a));
    } catch (e) { return routeErrorResult(e); }
    if (!r.ok) return textResult({ ok: false, error: r.error ?? "job failed", value: r.value ?? null, logs: r.logs }, true);
    const value = r.value;
    const rec = (value !== null && typeof value === "object" && !Array.isArray(value)) ? value as Record<string, unknown> : null;
    let buf: Buffer | null = null;
    let encoding = "unknown";
    if (rec && Array.isArray(rec.chunks)) {
      buf = Buffer.concat(rec.chunks.map((c) => Buffer.from(String(c), "latin1")));
      encoding = "latin1-chunks";
    } else if (rec && typeof (rec.bytecodeBase64 ?? rec.base64) === "string") {
      buf = Buffer.from(String(rec.bytecodeBase64 ?? rec.base64), "base64");
      encoding = "base64";
    } else if (rec && typeof rec.bytecode === "string") {
      buf = Buffer.from(rec.bytecode, "latin1");
      encoding = "latin1-string";
    } else if (typeof value === "string") {
      buf = Buffer.from(value, "latin1");
      encoding = "latin1-string";
    } else if (rec && Array.isArray(rec.bytes)) {
      buf = Buffer.from(rec.bytes.map((b) => Number(b) & 0xff));
      encoding = "bytes";
    }
    if (!buf) {
      return textResult({ ok: false, error: "bytecode_disasm: script_bytecode job returned no bytecode (chunks/base64/bytecode expected)", value: value ?? null }, true);
    }
    const disasm = disassembleBytecode(new Uint8Array(buf), {
      ...(typeof a.maxInstructionsPerProto === "number" ? { maxInstructionsPerProto: a.maxInstructionsPerProto } : {}),
    });
    // Same partial contract as bytecode_constants: recovered protos with a
    // parser error still return ok:true + partial:true, not an error envelope.
    const partial = !disasm.ok && Array.isArray(disasm.protos) && disasm.protos.length > 0;
    return textResult({
      ok: disasm.ok || partial,
      ...(partial ? { partial: true } : {}),
      encoding,
      byteLength: typeof rec?.byteLength === "number" ? rec.byteLength : buf.length,
      ...(typeof rec?.name === "string" ? { name: rec.name } : {}),
      ...(typeof rec?.path === "string" ? { path: rec.path } : {}),
      ...(typeof rec?.truncated === "boolean" ? { truncated: rec.truncated } : {}),
      version: disasm.version ?? null,
      disasm,
      bytecode: disasm,
      protos: disasm.protos,
      evidence: disasm.evidence ?? null,
      errors: disasm.errors,
      warnings: disasm.warnings,
    }, !disasm.ok && !partial);
  });

  regTool("game_profile", {
    description: "Per-place game profile store actions (server-side, no client): get a stored profile, ingest source/bytecode/discovery inventories, search all profiles, diff two places, list version history (history), diff two history versions (diff_history; fromIndex/toIndex default previous->newest), or what changed between history versions (what_changed). shape:\"compact\" compacts get/ingest profile payloads via compactProfile.",
    inputSchema: {
      action: z.enum(["get", "ingest", "search", "diff", "history", "diff_history", "what_changed"]),
      placeId: z.union([z.string(), z.number()]).optional(),
      placeIdB: z.union([z.string(), z.number()]).optional(),
      placeId2: z.union([z.string(), z.number()]).optional(),
      fromIndex: num, toIndex: num,
      query: str, kinds: z.array(z.string()).optional(), limit: num,
      shape: z.enum(["compact"]).optional(),
      sourceAnalysis: z.unknown().optional(), bytecode: z.unknown().optional(), discovery: z.unknown().optional(), meta: z.unknown().optional(),
    },
  }, async (a: Args) => {
    const action = typeof a.action === "string" ? a.action : "";
    const placeId = a.placeId ?? a.place_id;
    const hasPlaceId = (typeof placeId === "string" && placeId.length > 0) || typeof placeId === "number";
    const storeErr = (msg: string, code?: string) => textResult({ ok: false, error: msg, ...(code ? { code } : {}), action: action || null }, true);
    try {
      if (action === "get") {
        if (!hasPlaceId) return storeErr("game_profile get: missing placeId (string or number expected)", "invalid_argument");
        const profile = await profileStore.get(placeId as string | number);
        if (profile === null || profile === undefined) {
          return textResult({ ok: false, code: "not_found", error: `no profile for place ${String(placeId)} - run game_profile ingest first`, placeId: String(placeId) }, true);
        }
        return textResult({ ok: true, action, placeId: String(placeId), profile: a.shape === "compact" ? compactProfile(profile) : profile });
      }
      if (action === "ingest") {
        if (!hasPlaceId) return storeErr("game_profile ingest: missing placeId (string or number expected)", "invalid_argument");
        if (typeof profileStore.ingest !== "function") return storeErr("game_profile ingest unavailable: profile store has no ingest()");
        const input: Record<string, unknown> = {};
        if (a.sourceAnalysis !== undefined) input.sourceAnalysis = a.sourceAnalysis;
        if (a.bytecode !== undefined) input.bytecode = a.bytecode;
        if (a.discovery !== undefined) input.discovery = a.discovery;
        if (a.meta !== undefined) input.meta = a.meta;
        if (Object.keys(input).length === 0) {
          return storeErr("game_profile ingest: missing input (sourceAnalysis, bytecode, discovery, or meta expected)");
        }
        const profile = await profileStore.ingest(placeId as string | number, input);
        return textResult({ ok: true, action, placeId: String(placeId), profile: a.shape === "compact" ? compactProfile(profile) : profile });
      }
      if (action === "search") {
        if (typeof a.query !== "string" || a.query === "") return storeErr("game_profile search: missing query (non-empty string expected)", "invalid_argument");
        if (typeof profileStore.search !== "function") return storeErr("game_profile search unavailable: profile store has no search()");
        const results = await profileStore.search(a.query, {
          ...(Array.isArray(a.kinds) ? { kinds: a.kinds as string[] } : {}),
          ...(typeof a.limit === "number" ? { limit: a.limit } : {}),
        });
        return textResult({ ok: true, action, query: a.query, results });
      }
      if (action === "diff") {
        const placeIdB = a.placeIdB ?? a.placeId2 ?? a.toPlaceId;
        const hasB = (typeof placeIdB === "string" && placeIdB.length > 0) || typeof placeIdB === "number";
        if (!hasPlaceId || !hasB) return storeErr("game_profile diff: placeId and placeIdB (string or number) expected", "invalid_argument");
        if (typeof profileStore.diff !== "function") return storeErr("game_profile diff unavailable: profile store has no diff()");
        const diff = await profileStore.diff(placeId as string | number, placeIdB as string | number);
        return textResult({ ok: true, action, placeId: String(placeId), placeIdB: String(placeIdB), diff });
      }
      if (action === "history") {
        if (!hasPlaceId) return storeErr("game_profile history: missing placeId (string or number expected)", "invalid_argument");
        if (typeof profileStore.listHistory !== "function") return storeErr("game_profile history unavailable: profile store has no listHistory()");
        const history = await profileStore.listHistory(placeId as string | number);
        return textResult({ ok: true, action, placeId: String(placeId), history });
      }
      if (action === "diff_history") {
        if (!hasPlaceId) return storeErr("game_profile diff_history: missing placeId (string or number expected)", "invalid_argument");
        if (typeof profileStore.diffHistory !== "function") return storeErr("game_profile diff_history unavailable: profile store has no diffHistory()");
        const fromIndex = typeof a.fromIndex === "number" ? a.fromIndex : undefined;
        const toIndex = typeof a.toIndex === "number" ? a.toIndex : undefined;
        const diff = await profileStore.diffHistory(placeId as string | number, fromIndex, toIndex);
        return textResult({ ok: true, action, placeId: String(placeId), ...(fromIndex !== undefined ? { fromIndex } : {}), ...(toIndex !== undefined ? { toIndex } : {}), diff });
      }
      if (action === "what_changed") {
        if (!hasPlaceId) return storeErr("game_profile what_changed: missing placeId (string or number expected)", "invalid_argument");
        if (typeof profileStore.whatChanged !== "function") return storeErr("game_profile what_changed unavailable: profile store has no whatChanged()");
        const fromIndex = typeof a.fromIndex === "number" ? a.fromIndex : undefined;
        const toIndex = typeof a.toIndex === "number" ? a.toIndex : undefined;
        const result = await profileStore.whatChanged(placeId as string | number, fromIndex, toIndex);
        return textResult({ ok: true, action, placeId: String(placeId), ...(fromIndex !== undefined ? { fromIndex } : {}), ...(toIndex !== undefined ? { toIndex } : {}), whatChanged: result, result });
      }
      return storeErr(`game_profile: unknown action "${action}" (expected get|ingest|search|diff|history|diff_history|what_changed)`);
    } catch (e) {
      const code = (e as { code?: unknown } | null)?.code;
      return textResult({
        ok: false, action: action || null,
        error: e instanceof Error ? e.message : String(e),
        ...(typeof code === "string" && code ? { code } : {}),
        ...(hasPlaceId ? { placeId: String(placeId) } : {}),
      }, true);
    }
  });

  // ---------------------------------------------------------------------------
  // Script library tools (host-side store; run/broadcast via ScriptLibrary)
  // ---------------------------------------------------------------------------

  regTool("script_library_save", {
    description: "Save (create/overwrite) a Lua script in the host script library (.roblox-mcp/library). autoRun records opt-in for env-gated autoexec; never writes to executor folders.",
    inputSchema: { name: z.string(), source: z.string(), autoRun: z.boolean().optional() },
  }, async (a: Args) => {
    try {
      const source = typeof a.source === "string" ? a.source : (typeof a.code === "string" ? a.code : a.source);
      const saved = await library.save(a.name as string, source as string, { autoRun: a.autoRun === true });
      const bytes = typeof (saved as { size?: unknown }).size === "number" ? (saved as { size: number }).size : undefined;
      return textResult({ ok: true, ...saved, ...(bytes !== undefined ? { bytes } : {}) });
    } catch (e) { return libraryErrorResult(e); }
  });

  regTool("script_library_list", {
    description: "List host script-library entries (metadata only, no source).",
    inputSchema: {},
  }, async () => {
    try {
      const scripts = (await library.list()).map((s) => ({ ...s, bytes: (s as { size?: number }).size }));
      return textResult({ ok: true, count: scripts.length, scripts });
    } catch (e) { return libraryErrorResult(e); }
  });

  regTool("script_library_run", {
    description: "Run a saved library script on one client (client arg) or broadcast to every connected client (broadcast:true or client:\"*\").",
    inputSchema: { name: z.string(), client: str, broadcast: z.boolean().optional(), timeoutMs: num, confirm: z.boolean().optional() },
  }, async (a: Args) => {
    try {
      const client = clientOf(a);
      const broadcast = a.broadcast === true || client === "*";
      const opts: ScriptRunOptions = {};
      if (broadcast) opts.broadcast = true;
      else if (client !== undefined) opts.clientKey = client;
      if (typeof a.timeoutMs === "number") opts.timeoutMs = a.timeoutMs;
      const result = await library.run(a.name as string, opts);
      return textResult({ ...result, ok: result.ok }, !result.ok);
    } catch (e) { return libraryErrorResult(e); }
  });

  // ---------------------------------------------------------------------------
  // COVERAGE tools: remote_shadow_start/stop/events/query, scripts_harvest,
  // coverage_report. Loader job shapes verbatim from
 // (shadow_start/stop/events).
  // ---------------------------------------------------------------------------

  // Decode a script_bytecode job value to a latin1 string (same shapes as
  // bytecode_constants: chunks / base64 / bytecode string / bytes array).
  function bytecodeLatin1(value: unknown): string | null {
    if (typeof value === "string") return value;
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    const rec = value as Record<string, unknown>;
    if (Array.isArray(rec.chunks)) return rec.chunks.map((c) => String(c)).join("");
    if (typeof (rec.bytecodeBase64 ?? rec.base64) === "string") {
      return Buffer.from(String(rec.bytecodeBase64 ?? rec.base64), "base64").toString("latin1");
    }
    if (typeof rec.bytecode === "string") return rec.bytecode;
    if (Array.isArray(rec.bytes)) {
      return Buffer.from(rec.bytes.map((b) => Number(b) & 0xff)).toString("latin1");
    }
    return null;
  }

  regTool("remote_shadow_start", {
    description: "Start hook-free remote shadow taps on the client (loader shadow_start job: additive OnClientEvent connections on RemoteEvent/UnreliableRemoteEvent, bounded by maxRemotes). Returns the loader result; events are drained via remote_shadow_events.",
    inputSchema: { maxRemotes: num, includeUnreliable: z.boolean().optional(), timeoutMs: num, client: str },
  }, async (a: Args) => {
    const payload: Args = {};
    if (typeof a.maxRemotes === "number") payload.maxRemotes = a.maxRemotes;
    if (typeof a.includeUnreliable === "boolean") payload.includeUnreliable = a.includeUnreliable;
    return dispatch("shadow_start", payload, {
      timeoutMs: typeof a.timeoutMs === "number" ? a.timeoutMs : undefined, client: clientOf(a),
    });
  });

  regTool("remote_shadow_stop", {
    description: "Stop hook-free remote shadow taps on the client (loader shadow_stop job: disconnects shadow connections; buffered events are retained for a final remote_shadow_events drain).",
    inputSchema: { timeoutMs: num, client: str },
  }, async (a: Args) => dispatch("shadow_stop", {}, {
    timeoutMs: typeof a.timeoutMs === "number" ? a.timeoutMs : undefined, client: clientOf(a),
  }));

  regTool("remote_shadow_events", {
    description: "Drain buffered shadow events from the client (loader shadow_events job), record each into the server-side RemoteShadowStore under the effective clientKey, and return the newly stored events queried back from the store plus store stats. Poll again with sinceSeq = nextSince.",
    inputSchema: { limit: num, sinceSeq: num, clearAfterRead: z.boolean().optional(), timeoutMs: num, client: str },
  }, async (a: Args) => {
    // Loader shadow_events pages by seq (payload.sinceSeq number, returns
    // nextSince = last seq); the server store's sinceId is a separate local
    // id used only to query back newly stored events below.
    if (a.sinceSeq !== undefined && !(typeof a.sinceSeq === "number" && Number.isInteger(a.sinceSeq) && a.sinceSeq >= 0)) {
      return errResult("remote_shadow_events: sinceSeq must be a non-negative integer loader seq cursor", "invalid_argument");
    }
    if (a.limit !== undefined && !(typeof a.limit === "number" && Number.isInteger(a.limit) && a.limit >= 1)) {
      return errResult("remote_shadow_events: limit must be a positive integer", "invalid_argument");
    }
    const payload: Args = {};
    if (typeof a.limit === "number") payload.limit = a.limit;
    if (typeof a.sinceSeq === "number") payload.sinceSeq = a.sinceSeq;
    if (typeof a.clearAfterRead === "boolean") payload.clearAfterRead = a.clearAfterRead;
    const timeoutMs = typeof a.timeoutMs === "number" ? a.timeoutMs : 30_000;
    const client = clientOf(a);
    let r: Awaited<ReturnType<typeof submitTargeted>>;
    try {
      r = await submitTargeted("shadow_events", payload, timeoutMs, client);
    } catch (e) { return routeErrorResult(e); }
    if (!r.ok) return textResult({ ok: false, error: r.error ?? "job failed", value: r.value ?? null, logs: r.logs }, true);
    const rec = (r.value !== null && typeof r.value === "object" && !Array.isArray(r.value))
      ? r.value as Record<string, unknown> : null;
    const entries: unknown[] = rec && Array.isArray(rec.events) ? rec.events : [];
    const clientKey = resolveClientKey(bridgeLike, client) ?? effectiveClientKey(a);
    let stored = 0;
    let skipped = 0;
    let firstId: number | undefined;
    for (const entry of entries) {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) { skipped++; continue; }
      try {
        const recorded = shadowStore.record({ ...(entry as Record<string, unknown>), clientKey });
        if (firstId === undefined && typeof recorded?.id === "number") firstId = recorded.id;
        stored++;
      } catch { skipped++; }
    }
    const events = firstId !== undefined
      ? shadowStore.query({
          clientKey, sinceId: firstId - 1,
          ...(typeof a.limit === "number" ? { limit: a.limit } : {}),
        })
      : [];
    return textResult({
      ok: true, stored, skipped, clientKey,
      events, count: events.length,
      nextSince: typeof rec?.nextSince === "number" ? rec.nextSince : null,
      hasMore: rec?.hasMore ?? null,
      stats: shadowStore.stats(),
    });
  });

  regTool("remote_shadow_query", {
    description: "Query the server-side RemoteShadowStore only (no client needed): filter stored shadow events by remotePath / className / clientKey / sinceId with a limit, plus store stats. An empty store returns typed ok:false code no_traffic with guidance (a filter that matches nothing in a non-empty store is ok:true count:0).",
    inputSchema: { remotePath: str, className: str, clientKey: str, sinceId: num, limit: num },
  }, async (a: Args) => {
    const filter: Record<string, unknown> = {};
    if (typeof a.remotePath === "string") filter.remotePath = a.remotePath;
    if (typeof a.className === "string") filter.className = a.className;
    if (typeof a.clientKey === "string") filter.clientKey = a.clientKey;
    if (typeof a.sinceId === "number") filter.sinceId = a.sinceId;
    if (typeof a.limit === "number") filter.limit = a.limit;
    const events = shadowStore.query(filter);
    const stats = shadowStore.stats() as { total?: unknown } | null;
    const storeTotal = stats !== null && typeof stats === "object" && typeof stats.total === "number" ? stats.total : 0;
    if (events.length === 0 && storeTotal === 0) {
      return textResult({
        ok: false, code: "no_traffic",
        error: "remote_shadow_query: no shadow traffic in the RemoteShadowStore - start the shadow (remote_shadow_start) and drain it (remote_shadow_events) first",
        events, count: 0, stats,
        guidance: "start the shadow (remote_shadow_start), let traffic flow, then drain it server-side (remote_shadow_events)",
      }, true);
    }
    return textResult({ ok: true, events, count: events.length, stats });
  });

  regTool("remote_template", {
    description: "Server-side Luau remote templates from last 500 RemoteShadowStore events (no client), grouped by remote+method (RemoteFunction→InvokeServer, RemoteEvent/UnreliableRemoteEvent→FireServer, Bindables→Invoke/Fire), latest per group. remote (case-insensitive exact/substring)→that template incl. fireCode; miss→template_not_found+availableRemotes(≤20). No remote→top limit (def 20). method pre-filters. No traffic→no_traffic (remote_shadow_start, drain via remote_shadow_events). depth (def 2, clamp 0..8; deeper tables→nil), maxArgs (def 400, clamp 1..8000, incl. trailing '...'); echoes effectiveDepth/effectiveMaxArgs,depthRequested/maxArgsRequested,depthClamped/maxArgsClamped,depthDefaulted/maxArgsDefaulted. Invalid depth/maxArgs→invalid_argument pre-work.",
    inputSchema: { remote: str, method: str, limit: num, depth: num, maxArgs: num },
  }, async (a: Args) => {
    if (a.depth !== undefined && !(typeof a.depth === "number" && Number.isInteger(a.depth) && a.depth >= 0)) {
      return textResult({ ok: false, code: "invalid_argument", error: `remote_template: depth must be a non-negative integer (got ${JSON.stringify(a.depth)})` }, true);
    }
    if (a.maxArgs !== undefined && !(typeof a.maxArgs === "number" && Number.isInteger(a.maxArgs) && a.maxArgs >= 1)) {
      return textResult({ ok: false, code: "invalid_argument", error: `remote_template: maxArgs must be a positive integer (got ${JSON.stringify(a.maxArgs)})` }, true);
    }
    const eff = resolveTemplateOptions({
      ...(a.depth !== undefined ? { depth: a.depth } : {}),
      ...(a.maxArgs !== undefined ? { maxArgs: a.maxArgs } : {}),
    });
    const renderOptions = {
      effectiveDepth: eff.depth,
      depthRequested: eff.depthRequested,
      depthDefaulted: eff.depthDefaulted,
      depthClamped: eff.depthClamped,
      effectiveMaxArgs: eff.maxArgs,
      maxArgsRequested: eff.maxArgsRequested,
      maxArgsDefaulted: eff.maxArgsDefaulted,
      maxArgsClamped: eff.maxArgsClamped,
    };
    const raw = shadowQueryAll().slice(-500);
    const flowEvents = raw.map((e) => shadowToFlowEvent(e)).filter((e) => e !== null);
    const all = buildRemoteTemplates(flowEvents, { depth: eff.depth, maxArgs: eff.maxArgs });
    if (raw.length === 0 || all.length === 0) {
      return textResult({
        ok: false, code: "no_traffic",
        error: "no shadow traffic in the RemoteShadowStore; remote_template has nothing to build from",
        guidance: "start the shadow (remote_shadow_start), let traffic flow, then drain it server-side (remote_shadow_events) before asking for templates",
        stats: (() => { try { return shadowStore.stats(); } catch { return null; } })(),
        ...renderOptions,
      }, true);
    }
    const methodQ = typeof a.method === "string" && a.method.length > 0 ? a.method.toLowerCase() : undefined;
    const pool = methodQ !== undefined ? all.filter((t) => t.method.toLowerCase() === methodQ) : all;
    const availableRemotes = [...new Set(all.map((t) => t.remote))].slice(0, 20);
    if (typeof a.remote === "string" && a.remote.length > 0) {
      const found = findTemplate(pool, a.remote);
      if (!found) {
        return textResult({
          ok: false, code: "template_not_found",
          error: `no remote template matching "${a.remote}"${methodQ !== undefined ? ` with method "${a.method}"` : ""}`,
          remote: a.remote, availableRemotes,
          ...renderOptions,
        }, true);
      }
      return textResult({ ok: true, remote: found.remote, template: found, templates: [found], count: 1, totalTemplates: pool.length, eventsConsidered: flowEvents.length, ...renderOptions });
    }
    const limit = typeof a.limit === "number" && Number.isFinite(a.limit) ? Math.min(100, Math.max(1, Math.floor(a.limit))) : 20;
    const templates = pool.slice(0, limit);
    return textResult({ ok: true, templates, count: templates.length, totalTemplates: pool.length, eventsConsidered: flowEvents.length, ...renderOptions });
  });

  regTool("scripts_harvest", {
    description: "Bulk-harvest scripts from the client through existing bridge jobs only (script_list / script_decompile / script_bytecode; no host eval): decompile each script, optionally fetch bytecode when getscriptbytecode is scanned present, analyze server-side (source analyzer and/or bytecode parser by availability), and ingest into the GameProfileStore. Returns the harvest summary, per-script results, and the resumable manifest (pass it back as resume). pathPrefix optionally restricts harvest to scripts at/under that path (boundary-aware; excluded count surfaces as summary.filteredOut).",
    inputSchema: {
      placeId: z.union([z.string(), z.number()]),
      maxScripts: num, concurrency: num, timeBudgetMs: num, pathPrefix: str,
      resume: z.unknown().optional(), timeoutMs: num, client: str, incremental: z.boolean().optional(),
    },
  }, async (a: Args) => {
    const placeIdRaw = a.placeId ?? a.place_id;
    if (!((typeof placeIdRaw === "string" && placeIdRaw.length > 0) || typeof placeIdRaw === "number")) {
      return textResult({ ok: false, error: "scripts_harvest: missing placeId (string or number expected)" }, true);
    }
    const placeId = String(placeIdRaw);
    const timeoutMs = typeof a.timeoutMs === "number" ? a.timeoutMs : 30_000;
    const client = clientOf(a);
    // Bytecode availability is decided from the effective client's scan:
    // only then is the script_bytecode dep wired (loader requires
    // getscriptbytecode); otherwise harvest analyzes decompiled source only.
    const effKey = resolveClientKey(bridgeLike, client);
    const caps = effKey ? bridgeCapabilitiesFor(bridgeLike, effKey, capabilitiesByClient) : null;
    const presentLower = new Set(
      Object.entries(caps?.present ?? {})
        .filter(([, v]) => v !== "nil" && v !== "undefined" && v !== "")
        .map(([k]) => k.toLowerCase()),
    );
    const hasBytecodeFn = presentLower.has("getscriptbytecode");

 // per-script decompile source stats (filled by the paging callback
    // below) + the same chunk/budget caps as script_decompile's auto-pager.
    const harvestSourceMeta = new Map<string, { sourceChars: number; totalLength: number; truncated: boolean; pages: number; pageError?: string }>();
    const HARVEST_DECOMPILE_CHUNK_LIMIT = 190_000;
    const HARVEST_SOURCE_BUDGET_CHARS = 5_000_000;
    const deps: HarvestDeps = {
      listScripts: async ({ limit, cursor }) => {
        // Loader script_list has no cursor/offset: it returns the first
        // `limit` scripts (array of {name, class, path}). Without a cursor
        // ask for a wide page so one harvest sees the whole place; a cursor
        // (never emitted by this wrapper) would fall back to the page limit.
        const payload: Args = { limit: cursor === undefined ? Math.max(limit, 1000) : limit };
        if (cursor !== undefined) payload.cursor = cursor;
        const r = await submitTargeted("script_list", payload, timeoutMs, client);
        if (!r.ok) throw new Error(r.error ?? "script_list job failed");
        let rawList: unknown[] = [];
        const value = r.value;
        if (Array.isArray(value)) rawList = value;
        else if (value !== null && typeof value === "object") {
          const vrec = value as Record<string, unknown>;
          if (Array.isArray(vrec.scripts)) rawList = vrec.scripts;
          else if (Array.isArray(vrec.items)) rawList = vrec.items;
          else if (Array.isArray(vrec.list)) rawList = vrec.list;
        }
        const scripts: Array<{ path: string; name?: string; className?: string }> = [];
        for (const item of rawList) {
          if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
          const irec = item as Record<string, unknown>;
          const p = irec.path ?? irec.instancePath;
          if (typeof p !== "string" || p.length === 0) continue;
          const entry: { path: string; name?: string; className?: string } = { path: p };
          if (typeof irec.name === "string") entry.name = irec.name;
          const cls = irec.className ?? irec.class;
          if (typeof cls === "string") entry.className = cls;
          scripts.push(entry);
        }
        return { scripts };
      },
      decompile: async ({ path }) => {
 // page through loader decompile chunks (offset/nextOffset) so a
        // large script is stored in full when the budget allows instead of
        // silently keeping only the first ~8k-char chunk. Remaining prefix-only
        // when a later chunk fails or the 5,000,000-char cap is hit is surfaced
        // as sourceChars/totalLength/truncated + a corpus caveat.
        const parts: string[] = [];
        let offset = 0;
        let totalLength = 0;
        let pages = 0;
        let assembled = 0;
        let truncated = false;
        let pageError: string | undefined;
        for (;;) {
          let r: Awaited<ReturnType<typeof submitTargeted>>;
          try {
            r = await submitTargeted("script_decompile", { target: path, path, offset, limit: HARVEST_DECOMPILE_CHUNK_LIMIT }, timeoutMs, client);
          } catch (e) {
            if (pages === 0) return { error: e instanceof Error ? e.message : String(e) };
            pageError = `chunk at offset ${offset} failed: ${e instanceof Error ? e.message : String(e)}`;
            truncated = true;
            break;
          }
          if (!r.ok) {
            if (pages === 0) return { error: r.error ?? "decompile job failed" };
            pageError = `chunk at offset ${offset} failed: ${r.error ?? "decompile job failed"}`;
            truncated = true;
            break;
          }
          const value = r.value;
          let src: string | undefined;
          let rec: Record<string, unknown> | null = null;
          if (typeof value === "string") {
            if (pages === 0 && looksLikeDecompileErrorText(value)) return { error: value };
            src = value;
          } else if (value !== null && typeof value === "object" && !Array.isArray(value)) {
            rec = value as Record<string, unknown>;
            const candidate = rec.source ?? rec.text ?? rec.code;
            if (pages === 0) {
              const cat = decompileCategoryOf(rec);
              if (cat !== undefined || typeof candidate !== "string") {
                return { error: typeof rec.error === "string" && rec.error.length > 0 ? rec.error : "decompile failed" };
              }
            }
            if (typeof candidate === "string") {
              if (pages === 0 && looksLikeDecompileErrorText(candidate)) return { error: candidate };
              src = candidate;
            }
            if (typeof rec.totalLength === "number" && Number.isFinite(rec.totalLength) && rec.totalLength > totalLength) {
              totalLength = rec.totalLength;
            }
          }
          if (src === undefined) {
            if (pages === 0) return { error: "decompile job returned no source" };
            pageError = `chunk at offset ${offset} returned no source`;
            truncated = true;
            break;
          }
          parts.push(src);
          assembled += src.length;
          pages++;
          const recTruncated = rec?.truncated === true;
          const nx = typeof rec?.nextOffset === "number" && Number.isFinite(rec.nextOffset) ? rec.nextOffset : null;
          if (recTruncated && nx !== null && nx > offset && assembled < HARVEST_SOURCE_BUDGET_CHARS) {
            offset = nx;
            continue;
          }
          if (recTruncated) {
            // Truncated with no usable next cursor, or the char budget was hit:
            // what we have is a prefix only (never loop on a stuck cursor).
            truncated = true;
          }
          break;
        }
        const source = parts.join("");
        const effectiveTotal = totalLength > 0 ? Math.max(totalLength, source.length) : source.length;
        const isTruncated = truncated || source.length < effectiveTotal;
        harvestSourceMeta.set(path, {
          sourceChars: source.length,
          totalLength: effectiveTotal,
          truncated: isTruncated,
          pages,
          ...(pageError !== undefined ? { pageError } : {}),
        });
        return { source };
      },
      analyze: ({ source, bytecode }) => {
        const out: Record<string, unknown> = {};
        if (typeof source === "string") out.sourceAnalysis = analyzeSource(source);
        if (typeof bytecode === "string") {
          out.bytecode = parseBytecode(new Uint8Array(Buffer.from(bytecode, "latin1")));
        }
        return out;
      },
    };
    if (hasBytecodeFn) {
      deps.getBytecode = async ({ path }) => {
        const r = await submitTargeted("script_bytecode", { target: path, path }, timeoutMs, client);
        if (!r.ok) return { error: r.error ?? "script_bytecode job failed" };
        const latin1 = bytecodeLatin1(r.value);
        return latin1 !== null ? { bytecode: latin1 } : { error: "script_bytecode job returned no bytecode" };
      };
    }
    if (typeof profileStore.ingest === "function") {
      const ingest = profileStore.ingest.bind(profileStore);
      deps.profileIngest = async (pid, data) => {
        // Harvest hands us the analyze() result ({sourceAnalysis, bytecode});
        // normalize defensively to the GameProfileStore ingest shape.
        const input: Record<string, unknown> = {};
        if (data !== null && typeof data === "object" && !Array.isArray(data)) {
          const drec = data as Record<string, unknown>;
          if (drec.sourceAnalysis !== undefined) input.sourceAnalysis = drec.sourceAnalysis;
          if (drec.bytecode !== undefined) input.bytecode = drec.bytecode;
          if (drec.discovery !== undefined) input.discovery = drec.discovery;
          if (drec.meta !== undefined) input.meta = drec.meta;
          if (drec.sourceAnalysis === undefined && typeof drec.source === "string") {
            input.sourceAnalysis = analyzeSource(drec.source);
          }
        }
        if (Object.keys(input).length === 0) input.meta = {};
        return ingest(pid, input);
      };
    }
    try {
      const outcome = await harvestScripts(deps, {
        placeId,
        ...(typeof a.maxScripts === "number" ? { maxScripts: a.maxScripts } : {}),
        ...(typeof a.concurrency === "number" ? { concurrency: a.concurrency } : {}),
        ...(typeof a.timeBudgetMs === "number" ? { timeBudgetMs: a.timeBudgetMs } : {}),
        ...(typeof a.incremental === "boolean" ? { incremental: a.incremental } : {}),
        ...(typeof a.pathPrefix === "string" ? { pathPrefix: a.pathPrefix } : {}),
        ...(a.resume !== undefined && a.resume !== null && typeof a.resume === "object" && !Array.isArray(a.resume)
          ? { resume: a.resume as HarvestManifest }
          : {}),
        // Corpus sink: every successfully decompiled source is stored in the
        // script corpus (DI corpus, .roblox-mcp/corpus VFS default) so
        // scripts_search_corpus can search harvest runs. Sink failures are
        // non-fatal (counted as storeErrors by harvestScripts).
        storeSources: async (pid: string, scriptPath: string, source: string) => {
          await corpus.put(pid, scriptPath, source);
        },
      });
 // attach per-script source stats (sourceChars/totalLength/
      // truncated/pages) to each result and disclose prefix-only corpus
      // storage with a caveat naming the affected scripts.
      const results = (Array.isArray(outcome.results) ? outcome.results : []).map((res) => {
        const meta = harvestSourceMeta.get(res.path);
        return meta === undefined ? res : { ...res, ...meta };
      });
      const truncatedPaths = results
        .filter((res) => harvestSourceMeta.get(res.path)?.truncated === true)
        .map((res) => res.path);
      const caveats: string[] = [];
      if (truncatedPaths.length > 0) {
        const shown = truncatedPaths.slice(0, 10);
        caveats.push(
          `corpus: ${truncatedPaths.length} harvested script(s) stored only a prefix (sourceChars < totalLength) - scripts_search_corpus cannot see text past the stored prefix: ${shown.join(", ")}${truncatedPaths.length > shown.length ? ", ..." : ""}`,
        );
      }
      return textResult({
        ok: true, placeId, clientKey: effKey,
        summary: outcome.summary, manifest: outcome.manifest, results,
        caveats,
        ...(truncatedPaths.length > 0 ? { corpusTruncated: true, truncatedScripts: truncatedPaths } : {}),
      });
    } catch (e) {
      const code = (e as { code?: unknown } | null)?.code;
      return textResult({
        ok: false, placeId,
        error: e instanceof Error ? e.message : String(e),
        ...(typeof code === "string" && code ? { code } : {}),
      }, true);
    }
  });

  regTool("coverage_report", {
    description: "Coverage audit matrix (services x content types) with effective verdicts for the effective client's latest capability scan (server-side; no client job dispatched). With no scan, returns the research-verdict report with a caveat.",
    inputSchema: { client: str },
  }, async (a: Args) => {
    const effKey = resolveClientKey(bridgeLike, clientOf(a));
    const caps = effKey ? bridgeCapabilitiesFor(bridgeLike, effKey, capabilitiesByClient) : null;
    const report = reportCoverage(caps ?? null);
    const markdown = renderCoverageMarkdown(report);
    return textResult({
      ok: true, report, markdown, rendered: markdown,
      clientKey: effKey, executor: caps?.executor ?? null,
      caveat: caps
        ? null
        : "no capability scan for the effective client; showing research verdicts only (gated cells are not upgraded)",
    });
  });

  // ---------------------------------------------------------------------------
  // fix18 wiring: Drawing / WebSocket / connections / GC / saveinstance /
  // telemetry / instance mutation + undo / host_close / projection /
  // tool_search. Loader job kinds verbatim from roblox/loader.lua HANDLERS.
  // ---------------------------------------------------------------------------

  const jobArgs = { timeoutMs: num, client: str };
  // Canonical tagged-prop shape (see LOADER_DESERIALIZE_TAGS above): scalars
  // pass through; From/To arrays [x,y,z] -> tagged Vector3; Color/*Color
  // arrays [r,g,b] -> tagged Color3; tagged {__type, ...} objects validate
  // and pass through for the loader to deserialize. Malformed shapes are a
  // typed invalid_argument BEFORE dispatch (no partial apply).
  async function drawingTool(kind: "drawing_create" | "drawing_update", a: Args): Promise<ToolResult> {
    const next: Args = { ...a };
    for (const key of ["props", "properties"] as const) {
      if (next[key] !== undefined) {
        const n = normalizeDrawingProps(next[key]);
        if (!n.ok || !n.props) return errResult(`drawing props: ${n.error ?? "invalid props"}`, "invalid_argument");
        next[key] = n.props;
      }
    }
    return jobTool(kind, kind, next);
  }
  regTool("drawing_create", {
    description: "Create a live Drawing object in the client (loader drawing_create job; gated on Drawing.new). Props: scalars, From/To/Position/Size [x,y] arrays (-> Vector2; [x,y,z] drops z, tagged Vector3 flattened to Vector2), Color/*Color [r,g,b] arrays (-> Color3), or canonical tagged shapes {__type:\"Vector2\"|\"Vector3\"|\"Color3\"|\"UDim2\"|\"UDim\"|\"Rect\"|\"CFrame\"|\"Enum\"|\"EnumItem\"|\"BrickColor\"|\"Instance\", ...} validated tools-side. Returns the drawing id (under value.id / id as a game-data envelope; pass its .data string to drawing_update/drawing_remove).",
    inputSchema: { type: str, class: str, props: z.unknown().optional(), properties: z.unknown().optional(), ...jobArgs },
  }, async (a: Args) => drawingTool("drawing_create", a));
  regTool("drawing_update", {
    description: "Update props of a live Drawing object by id (loader drawing_update job; gated on Drawing.new). Same canonical tagged/array prop shapes as drawing_create; malformed shapes fail typed before dispatch.",
    inputSchema: { id: z.union([z.string(), z.number()]), props: z.unknown().optional(), properties: z.unknown().optional(), ...jobArgs },
  }, async (a: Args) => drawingTool("drawing_update", a));
  regTool("drawing_remove", {
    description: "Destroy/remove a live Drawing object by id (loader drawing_remove job; gated on Drawing.new).",
    inputSchema: { id: z.union([z.string(), z.number()]), ...jobArgs },
  }, async (a: Args) => jobTool("drawing_remove", "drawing_remove", a));
  regTool("drawing_list", {
    description: "List live Drawing objects tracked by the loader (loader drawing_list job; gated on Drawing.new). MB-49: the loader only tracks objects created/updated/removed through drawing_create/drawing_update/drawing_remove; foreign Drawing.new() objects created directly by other scripts are not enumerated. The response declares scope:\"tool\" and a caveat saying so.",
    inputSchema: { ...jobArgs },
  }, async (a: Args) => {
    const res = await jobTool("drawing_list", "drawing_list", a);
    try {
      const first = res.content[0];
      if (!first || first.type !== "text") return res;
      const body = JSON.parse(first.text) as Record<string, unknown>;
      if (body === null || typeof body !== "object" || Array.isArray(body)) return res;
      const note = "scope is \"tool\": the loader lists only Drawing objects created via drawing_create/drawing_update/drawing_remove; foreign Drawing.new() objects created directly by other scripts are not enumerated (loader draw-cache scan not available).";
      const prior = Array.isArray(body.caveats) ? body.caveats as unknown[] : [];
      return textResult({
        ...body, scope: "tool", foreignObjectsIncluded: false,
        caveats: [...prior, note],
        ...(body.value !== null && typeof body.value === "object" && !Array.isArray(body.value)
          ? { value: { ...(body.value as Record<string, unknown>), scope: "tool", foreignObjectsIncluded: false } }
          : {}),
      }, res.isError === true);
    } catch { return res; }
  });
  regTool("ws_connect", {
    description: "Open an executor WebSocket from the client (loader ws_connect job; gated on WebSocket.connect/WebSocket.new). Returns a ws id for ws_send/ws_poll/ws_close.",
    inputSchema: { url: z.string(), ...jobArgs },
  }, async (a: Args) => jobTool("ws_connect", "ws_connect", a));
  regTool("ws_send", {
    description: "Send text on an open executor WebSocket by id (loader ws_send job). `message` is accepted as an alias for `data`.",
    inputSchema: { id: z.union([z.string(), z.number()]), data: str, message: str, ...jobArgs },
  }, async (a: Args) => {
    const p: Args = { ...a };
    if (p.data === undefined && typeof p.message === "string") p.data = p.message;
    delete p.message;
    return jobTool("ws_send", "ws_send", p);
  });
  regTool("ws_poll", {
    description: "Drain buffered incoming messages from an executor WebSocket by id (loader ws_poll job; capped buffer).",
    inputSchema: { id: z.union([z.string(), z.number()]), limit: num, ...jobArgs },
  }, async (a: Args) => jobTool("ws_poll", "ws_poll", a));
  regTool("ws_close", {
    description: "Close an executor WebSocket by id (loader ws_close job; optional numeric code/reason).",
    inputSchema: { id: z.union([z.string(), z.number()]), code: num, reason: str, ...jobArgs },
  }, async (a: Args) => jobTool("ws_close", "ws_close", a));
  regTool("getconnections", {
    description: "List connections of a signal without firing them (loader getconnections job; gated on getconnections). Resolve the signal via instancePath/path + signalName, a dotted signalName, or a bare signal name.",
    inputSchema: { instancePath: str, path: str, signalName: str, signal: str, ...jobArgs },
  }, async (a: Args) => jobTool("getconnections", "getconnections", a));
  regTool("search_gc", {
    description: "Scan the client GC via getgc (loader search_gc/gc_scan job; gated on getgc/filtergc): type histogram + capped serialized sample. Functions are described, never called. upvalueContains:{key?,value?} narrows the scan to functions whose upvalues match (executor filtergc when present, else the loader's bounded manual scan); function samples carry a handle that feeds upvalues/function_info/function_constants/function_protos/script_decompile{functionHandle}.",
    inputSchema: { typeFilter: str, includeTables: z.boolean().optional(), upvalueContains: z.unknown().optional(), limit: num, ...jobArgs },
  }, async (a: Args) => jobTool("search_gc", "search_gc", a));
  regTool("heap_strings", {
    description: "Harvest strings from the client GC via getgc(true) (loader heap_strings job; gated on getgc): deduplicated printable strings >=4 chars, optional case-insensitive plain substring query, capped by limit (loader default 200, clamp 1..1000) and maxScan (loader default 50000, clamp 1..200000). Returns the loader result {strings,count,scanned,truncated,query}.",
    inputSchema: { query: str, limit: num, maxScan: num, ...jobArgs },
  }, async (a: Args) => jobTool("heap_strings", "heap_strings", a));
  regTool("registry_find", {
    description: "Scan the client Lua registry (getreg/debug.getregistry; loader registry_find job, gated on getreg) for tables containing ALL of `keys` — e.g. keys=[\"FireServer\",\"BindEvents\"] locates the game's Network library table. Read-only descriptors: matching tables' string key lists only (values never called).",
    inputSchema: { keys: z.array(z.string()), limit: num, ...jobArgs },
  }, async (a: Args) => jobTool("registry_find", "registry_find", a));
  // ---------------------------------------------------------------------------
  // saveinstance_export — design §5 / §9 (D1–D12 frozen).
  // Host-side contract: strict arg validation (unknown keys rejected), caps
  // clamped per §5.5 (clamps reported in capsEffective), derived bridge
  // timeout `clamp(timeBudgetMs + 30_000, 60_000, 3_660_000)` (auto-sentinel
  // budgets derive the full 3,660,000 — the loader may rescale, A3 §1.8/§2.3), typed
  // five-code failure taxonomy, and R4 export-record persistence.
  // Always listed (D11); the handler inspects the cached scan itself for the
  // executor fallback instead of a listing gate.
  // ---------------------------------------------------------------------------
  const SI_MAX_INSTANCES_DEFAULT = 200000;
  const SI_MAX_INSTANCES_HARD = 1_000_000;
  const SI_MAX_BYTES_DEFAULT = 268435456;
  const SI_MAX_BYTES_HARD = 1073741824;
  const SI_TIME_BUDGET_DEFAULT_MS = 600000;
  const SI_TIME_BUDGET_HARD_MS = 3600000;
  const SI_CHUNK_BYTES_DEFAULT = 4194304;
  const SI_CHUNK_BYTES_HARD = 16777216;
  const SI_TIMEOUT_MARGIN_MS = 30_000;
  const SI_TIMEOUT_MIN_MS = 60_000;
  const SI_TIMEOUT_MAX_MS = 3_660_000;
  const SI_ROOT_DEFAULT = "game";
  const SI_EXPORT_ARG_KEYS = new Set([
    "root", "format", "engine", "maxInstances", "maxBytes", "timeBudgetMs", "chunkBytes",
    "scripts", "confirm", "timeoutMs", "client",
  ]);
  const SI_SCRIPTS_ARG_KEYS = new Set(["mode", "saveBytecodeIfNoDecompile", "perScriptTimeoutMs"]);
  const SI_FAILURE_CODES = new Set(["too_large", "timeout", "invalid_argument", "not_found", "io"]);
  regTool("saveinstance_export", {
    description: "Export client DataModel/subtree→Studio file via loader pure-Luau serializer (always listed). root(def \"game\"), format \"binary\"|\"xml\"(def binary), engine \"auto\"|\"builtin\"|\"executor\"(def auto; auto→scan-proven executor saveinstance() only if builtin unavailable), maxInstances(def 200000,hard 1000000), maxBytes(def 268435456,hard 1073741824), timeBudgetMs(def 600000,hard 3600000; omitted/=600000 auto-sentinel: loader rescales post-enumeration ≤hard, else verbatim), scripts{mode,saveBytecodeIfNoDecompile,perScriptTimeoutMs}, confirm:true, timeoutMs(omitted: clamp(timeBudgetMs+30000,60000,3660000); auto→3660000). Unknown keys→invalid_argument. Success {ok,exportId,engine,transport,format,complete,artifactPath,artifactName,startedAtMs,sizeBytes,sha256,capsEffective,attempts,skipped,scripts,elapsedMs,progress?,timeoutMs,timeoutDerived,recordPath?}; failures code too_large|timeout|invalid_argument|not_found|io +reason,attempts,partial,progress?/histogram?.",
    inputSchema: {
      root: str, format: z.enum(["binary", "xml"]).optional(), engine: z.enum(["auto", "builtin", "executor"]).optional(),
      maxInstances: num, maxBytes: num, timeBudgetMs: num, chunkBytes: num,
      scripts: z.unknown().optional(),
      confirm: z.boolean().optional(), timeoutMs: num, client: str,
    },
  }, async (a: Args) => {
    try {
      const bad = (error: string, reason: string) => textResult({ ok: false, code: "invalid_argument", reason, error, attempts: [] }, true);
      for (const key of Object.keys(a)) {
        if (!SI_EXPORT_ARG_KEYS.has(key)) return bad(`saveinstance_export: unknown argument "${key}" (allowed: ${[...SI_EXPORT_ARG_KEYS].join(", ")})`, "unknown_argument");
      }
      // root
      let root = SI_ROOT_DEFAULT;
      if (a.root !== undefined) {
        if (typeof a.root !== "string" || a.root.trim().length === 0) return bad("saveinstance_export: root must be a non-empty string", "bad_root");
        root = a.root.trim();
      }
      // format / engine
      let format: "binary" | "xml" = "binary";
      if (a.format !== undefined) {
        if (a.format !== "binary" && a.format !== "xml") return bad('saveinstance_export: format must be "binary" or "xml"', "bad_format");
        format = a.format;
      }
      let engine: "auto" | "builtin" | "executor" = "auto";
      if (a.engine !== undefined) {
        if (a.engine !== "auto" && a.engine !== "builtin" && a.engine !== "executor") return bad('saveinstance_export: engine must be "auto", "builtin" or "executor"', "bad_engine");
        engine = a.engine;
      }
      // caps: clamp to [1, hard], report every clamp in capsEffective.clamped
      const clamped: string[] = [];
      const clampCap = (raw: unknown, name: string, def: number, hard: number): number | ToolResult => {
        if (raw === undefined || raw === null) return def;
        if (typeof raw !== "number" || !Number.isFinite(raw)) {
          return textResult({ ok: false, code: "invalid_argument", reason: `bad_${name}`, error: `saveinstance_export: ${name} must be a finite number`, attempts: [] }, true);
        }
        const floored = Math.floor(raw);
        if (floored < 1) { clamped.push(name); return 1; }
        if (floored > hard) { clamped.push(name); return hard; }
        if (floored !== raw) clamped.push(name);
        return floored;
      };
      const capOrErr = (v: number | ToolResult): v is ToolResult => typeof v !== "number";
      const ci = clampCap(a.maxInstances, "maxInstances", SI_MAX_INSTANCES_DEFAULT, SI_MAX_INSTANCES_HARD);
      if (capOrErr(ci)) return ci;
      const cb = clampCap(a.maxBytes, "maxBytes", SI_MAX_BYTES_DEFAULT, SI_MAX_BYTES_HARD);
      if (capOrErr(cb)) return cb;
      const ct = clampCap(a.timeBudgetMs, "timeBudgetMs", SI_TIME_BUDGET_DEFAULT_MS, SI_TIME_BUDGET_HARD_MS);
      if (capOrErr(ct)) return ct;
      const cc = clampCap(a.chunkBytes, "chunkBytes", SI_CHUNK_BYTES_DEFAULT, SI_CHUNK_BYTES_HARD);
      if (capOrErr(cc)) return cc;
      const maxInstances = ci as number;
      const maxBytes = cb as number;
      const timeBudgetMs = ct as number;
      const chunkBytes = cc as number;
      // scripts
      let scriptMode: "decompile-or-placeholder" | "noscripts" = "decompile-or-placeholder";
      let saveBytecode = false;
      let perScriptTimeoutMs = 3000;
      let scriptClamped = false;
      if (a.scripts !== undefined) {
        const s = a.scripts;
        if (s === null || typeof s !== "object" || Array.isArray(s)) return bad("saveinstance_export: scripts must be an object", "bad_scripts");
        const srec = s as Record<string, unknown>;
        for (const key of Object.keys(srec)) {
          if (!SI_SCRIPTS_ARG_KEYS.has(key)) return bad(`saveinstance_export: unknown scripts argument "${key}" (allowed: ${[...SI_SCRIPTS_ARG_KEYS].join(", ")})`, "bad_scripts");
        }
        if (srec.mode !== undefined) {
          if (srec.mode !== "decompile-or-placeholder" && srec.mode !== "noscripts") {
            return bad('saveinstance_export: scripts.mode must be "decompile-or-placeholder" or "noscripts"', "bad_scripts");
          }
          scriptMode = srec.mode;
        }
        if (srec.saveBytecodeIfNoDecompile !== undefined) {
          if (typeof srec.saveBytecodeIfNoDecompile !== "boolean") return bad("saveinstance_export: scripts.saveBytecodeIfNoDecompile must be a boolean", "bad_scripts");
          saveBytecode = srec.saveBytecodeIfNoDecompile;
        }
        if (srec.perScriptTimeoutMs !== undefined) {
          if (typeof srec.perScriptTimeoutMs !== "number" || !Number.isFinite(srec.perScriptTimeoutMs)) {
            return bad("saveinstance_export: scripts.perScriptTimeoutMs must be a finite number", "bad_scripts");
          }
          const f = Math.floor(srec.perScriptTimeoutMs);
          if (f !== srec.perScriptTimeoutMs || f < 0 || f > 30000) scriptClamped = true;
          perScriptTimeoutMs = Math.min(30000, Math.max(0, f));
        }
      }
      // timeout: explicit ms honoured, else derived clamp(timeBudgetMs + margin, 60s, 61min).
      // Auto sentinel (A3 §1.8/§2.3): an omitted budget or exactly 600000 lets the
      // loader rescale up to the 3600000 hard cap after enumeration, and the host
      // cannot know expectedScripts pre-dispatch — so the derived bridge timeout
      // is the full SI_TIMEOUT_MAX_MS, never clamp(600000+margin).
      const budgetAuto = a.timeBudgetMs === undefined || a.timeBudgetMs === null ||
        (typeof a.timeBudgetMs === "number" && Number.isFinite(a.timeBudgetMs) && Math.floor(a.timeBudgetMs) === SI_TIME_BUDGET_DEFAULT_MS);
      const derivedTimeoutMs = budgetAuto
        ? SI_TIMEOUT_MAX_MS
        : Math.min(SI_TIMEOUT_MAX_MS, Math.max(SI_TIMEOUT_MIN_MS, timeBudgetMs + SI_TIMEOUT_MARGIN_MS));
      let timeoutMs = derivedTimeoutMs;
      let timeoutDerived = true;
      if (a.timeoutMs !== undefined && a.timeoutMs !== null) {
        if (typeof a.timeoutMs !== "number" || !Number.isFinite(a.timeoutMs) || a.timeoutMs <= 0) {
          return bad("saveinstance_export: timeoutMs must be a positive finite number", "bad_timeout");
        }
        timeoutMs = Math.floor(a.timeoutMs);
        timeoutDerived = false;
      }
      const exportId = `si-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
      const artifactBase = `.roblox-mcp/exports/${exportId}`;
      // Host-computed caps win for clamps; loader's reported effective caps are kept under loaderCapsEffective.
      const mergeCaps = (ours: Record<string, unknown>, loaderCaps: unknown): Record<string, unknown> => {
        if (loaderCaps === null || typeof loaderCaps !== "object" || Array.isArray(loaderCaps)) return ours;
        const lrec = loaderCaps as Record<string, unknown>;
        const out: Record<string, unknown> = { ...ours };
        for (const k of Object.keys(out)) {
          if (out[k] !== undefined && lrec[k] !== undefined && lrec[k] !== out[k]) out.loaderCapsEffective = lrec;
        }
        return out;
      };
      const capsEffective = {
        maxInstances, maxBytes, timeBudgetMs, chunkBytes,
        ...(clamped.length > 0 ? { clamped } : {}),
        ...(scriptClamped ? { scriptsClamped: true } : {}),
      };
      // Cached-scan inspection for the executor fallback (D4 / D11): never a guessed call.
      const capsNow = (() => { try { return bridge.getCapabilities(); } catch { return null; } })();
      const presentNow = capsNow && capsNow.present ? Object.entries(capsNow.present) : [];
      const scanPresentKeys = presentNow
        .filter(([, v]) => v !== "nil" && v !== "undefined" && v !== "")
        .map(([k]) => k);
      const executorSaveInstancePresent = scanPresentKeys.some((k) => k.toLowerCase() === "saveinstance");
      // NOTE: on bridge timeout we have no loader result, so `partial` stays
      // null (never synthesize a staging path); progress still reports bytes.
      const progressOf = (exportIdForProgress: string, fromLoader: unknown): Record<string, unknown> | undefined => {
        if (fromLoader !== null && typeof fromLoader === "object" && !Array.isArray(fromLoader)) return fromLoader as Record<string, unknown>;
        try {
          const get = (bridge as unknown as { getSaveinstanceProgress?: (id: string) => Record<string, unknown> | undefined }).getSaveinstanceProgress;
          if (typeof get === "function") return get.call(bridge, exportIdForProgress);
        } catch { /* progress is additive */ }
        return undefined;
      };
      const fail = (fields: {
        code: string; reason: string; error?: string; exportId?: string; engine?: string;
        attempts?: unknown[]; partial?: { artifactPath: string; bytesWritten: number } | null;
        progress?: Record<string, unknown>; histogram?: unknown; extra?: Record<string, unknown>;
      }): ToolResult => {
        const body: Record<string, unknown> = {
          ok: false,
          code: fields.code,
          reason: fields.reason,
          ...(fields.error !== undefined ? { error: fields.error } : {}),
          exportId: fields.exportId ?? exportId,
          engine: fields.engine ?? engine,
          attempts: Array.isArray(fields.attempts) ? fields.attempts : [],
          partial: fields.partial ?? null,
        };
        if (fields.progress !== undefined) body.progress = fields.progress;
        if (fields.histogram !== undefined) body.histogram = fields.histogram;
        const mergedCaps = fields.extra?.capsEffective !== undefined
          ? fields.extra.capsEffective as Record<string, unknown>
          : capsEffective;
        if (fields.extra) for (const [k, v] of Object.entries(fields.extra)) body[k] = v;
        body.capsEffective = mergedCaps;
        body.timeoutMs = timeoutMs;
        body.executorFallbackAvailable = executorSaveInstancePresent;
        return textResult(body, true);
      };
      // engine:"executor" without a scan-proven saveinstance is a typed failure, never a blind call.
      if (engine === "executor" && !executorSaveInstancePresent) {
        return fail({
          code: "io", reason: "serializer_unavailable",
          error: "executor engine requested but saveinstance() is not proven by the cached capability scan",
          engine: "executor",
          attempts: [{ engine: "executor", outcome: "unavailable", detail: "saveinstance not scan-proven in cached capability scan" }],
        });
      }
      const payload: Args = {
        exportId, root, format, engine,
        maxInstances, maxBytes, timeBudgetMs, chunkBytes,
        scripts: { mode: scriptMode, saveBytecodeIfNoDecompile: saveBytecode, perScriptTimeoutMs },
        artifactRelHint: artifactBase,
      };
      const startedAtMs = Date.now();
      const client = clientOf(a);
      let result: { ok: boolean; value?: unknown; error?: string; logs?: unknown };
      try {
        result = await submitTargeted("saveinstance_export", payload, timeoutMs, client);
      } catch (e) {
        const route = routeCodeOf(e);
        if (route) return routeErrorResult(e);
        const msg = e instanceof Error ? e.message : String(e);
        if (/tim(e|ed)\s*out|timed out/i.test(msg)) {
          const progress = progressOf(exportId, undefined);
          return fail({
            code: "timeout", reason: "bridge_timeout", error: msg,
            partial: null,
            ...(progress ? { progress } : {}),
          });
        }
        if (/unsupported job kind|no handler|not a function/i.test(msg)) {
          return fail({
            code: "io", reason: "serializer_unavailable", error: msg,
            attempts: [{ engine: "builtin", outcome: "unavailable", detail: "loader has no saveinstance_export handler (outdated loader?)" }],
          });
        }
        return fail({
          code: "io", reason: "executor_failed", error: msg,
          attempts: [{ engine, outcome: "failed", detail: msg }],
        });
      }
      if (!result.ok) {
        const msg = typeof result.error === "string" ? result.error : "saveinstance_export job failed";
        if (/tim(e|ed)\s*out|timed out/i.test(msg)) {
          const progress = progressOf(exportId, undefined);
          return fail({
            code: "timeout", reason: "bridge_timeout", error: msg,
            partial: null,
            ...(progress ? { progress } : {}),
          });
        }
        if (/unsupported job kind|no handler/i.test(msg)) {
          return fail({
            code: "io", reason: "serializer_unavailable", error: msg,
            attempts: [{ engine: "builtin", outcome: "unavailable", detail: "loader has no saveinstance_export handler (outdated loader?)" }],
          });
        }
        if (/^SI_FAIL:/.test(msg)) {
          const m = msg.match(/^SI_FAIL:([a-z_]+):([a-z0-9_]+)/i);
          const loaderCode = m && m[1] && SI_FAILURE_CODES.has(m[1]) ? m[1] : "io";
          return fail({
            code: loaderCode, reason: m && m[2] ? m[2] : "executor_failed", error: msg,
            attempts: [{ engine, outcome: "failed", detail: msg }],
          });
        }
        return fail({
          code: "io", reason: "executor_failed", error: msg,
          attempts: [{ engine, outcome: "failed", detail: msg }],
          extra: { logs: result.logs },
        });
      }
      const valueRec: Record<string, unknown> =
        result.value !== null && typeof result.value === "object" && !Array.isArray(result.value)
          ? (result.value as Record<string, unknown>)
          : {};
      // Loader returned a typed failure table (job itself ok:true at bridge level).
      if (valueRec.ok === false) {
        const loaderExportId = typeof valueRec.exportId === "string" && valueRec.exportId.length > 0 ? valueRec.exportId : exportId;
        const loaderCode = typeof valueRec.code === "string" && SI_FAILURE_CODES.has(valueRec.code) ? valueRec.code : "io";
        const loaderReason = typeof valueRec.reason === "string" && valueRec.reason.length > 0
          ? valueRec.reason
          : (typeof valueRec.error === "string" ? valueRec.error : "executor_failed");
        const loaderProgress = progressOf(loaderExportId, valueRec.progress);
        const loaderPartial = valueRec.partial !== null && typeof valueRec.partial === "object" && !Array.isArray(valueRec.partial)
          ? valueRec.partial as { artifactPath: string; bytesWritten: number }
          : null;
        return fail({
          code: loaderCode, reason: loaderReason,
          ...(typeof valueRec.error === "string" ? { error: valueRec.error } : {}),
          exportId: loaderExportId,
          engine: typeof valueRec.engine === "string" ? valueRec.engine : engine,
          attempts: Array.isArray(valueRec.attempts) ? valueRec.attempts : [],
          partial: loaderPartial,
          ...(loaderProgress !== undefined ? { progress: loaderProgress } : {}),
          ...(valueRec.histogram !== undefined ? { histogram: valueRec.histogram } : {}),
          extra: valueRec.capsEffective !== undefined ? { capsEffective: mergeCaps(capsEffective, valueRec.capsEffective) } : undefined,
        });
      }
      // Success (builtin or executor). Normalise the R4 fields at the top level.
      const loaderExportId = typeof valueRec.exportId === "string" && valueRec.exportId.length > 0 ? valueRec.exportId : exportId;
      const effectiveEngine = typeof valueRec.engine === "string" ? valueRec.engine : engine;
      const completionMs = Date.now();
      const progress = progressOf(loaderExportId, valueRec.progress);
      const record: Record<string, unknown> = {
        exportId: loaderExportId,
        artifactPath: typeof valueRec.artifactPath === "string" ? valueRec.artifactPath : null,
        artifactName: typeof valueRec.artifactName === "string" ? valueRec.artifactName : null,
        format: typeof valueRec.format === "string" ? valueRec.format : format,
        engine: effectiveEngine,
        transport: typeof valueRec.transport === "string" ? valueRec.transport : null,
        correlation: typeof valueRec.correlation === "string" ? valueRec.correlation : (typeof valueRec.artifactPath === "string" ? "exportId" : "mtime-window"),
        startedAtMs,
        completedAtMs: completionMs,
        sizeBytes: typeof valueRec.sizeBytes === "number" ? valueRec.sizeBytes : null,
        sha256: typeof valueRec.sha256 === "string" ? valueRec.sha256 : null,
        complete: valueRec.complete !== false,
        capsEffective: valueRec.capsEffective ?? capsEffective,
        attempts: Array.isArray(valueRec.attempts) ? valueRec.attempts : [],
      };
      const persisted = await persistSaveinstanceExportRecord(loaderExportId, record);
      const body: Record<string, unknown> = {
        ...valueRec,
        ok: true,
        exportId: loaderExportId,
        engine: effectiveEngine,
        startedAtMs,
        completedAtMs: completionMs,
        capsEffective: valueRec.capsEffective !== undefined ? mergeCaps(capsEffective, valueRec.capsEffective) : capsEffective,
        attempts: Array.isArray(valueRec.attempts) ? valueRec.attempts : [],
        timeoutMs,
        timeoutDerived,
        ...(progress !== undefined ? { progress } : {}),
        ...("recordPath" in persisted ? { recordPath: persisted.recordPath } : { exportRecordError: persisted.error }),
      };
      return textResult(body);
    } catch (e) { return codedErrorResult(e); }
  });
  regTool("telemetry", {
    description: "Sample client telemetry (loader telemetry job): fps, pingMs, memoryKb with per-field sources; unavailable fields are honest nulls. Gated on getfps/getping/gcinfo/getmemoryusage scan presence.",
    inputSchema: { ...jobArgs },
  }, async (a: Args) => jobTool("telemetry", "telemetry", a));

  function parentPathOf(p: string): string | undefined {
    const idx = p.lastIndexOf(".");
    return idx > 0 ? p.slice(0, idx) : undefined;
  }
  function lastSegmentOf(p: string): string {
    const idx = p.lastIndexOf(".");
    return idx >= 0 ? p.slice(idx + 1) : p;
  }
  async function mutationTool(kind: string, action: "set_properties" | "create" | "destroy", aIn: Args): Promise<ToolResult> {
    const timeoutMs = typeof aIn.timeoutMs === "number" ? aIn.timeoutMs : 30_000;
    const client = clientOf(aIn);
    // Loader decodePropertyValue rebuilds only Vector3/Vector2/Color3/UDim2/
    // UDim tagged values (see LOADER_PROPERTY_TAGS); validate tools-side so
    // unsupported tags/arrays fail typed instead of a silent per-prop error.
    let a: Args = aIn;
    if (action !== "destroy" && aIn.properties !== undefined) {
      const n = normalizeInstancePropertyValues(aIn.properties);
      if (!n.ok || !n.props) return errResult(`instance properties: ${n.error ?? "invalid properties"}`, "invalid_argument");
      a = { ...aIn, properties: n.props };
    }
    let r: Awaited<ReturnType<typeof submitTargeted>>;
    try {
      r = await submitTargeted(kind, stripTimeout(a), timeoutMs, client);
    } catch (e) { return routeErrorResult(e); }
    if (!r.ok) return textResult({ ok: false, error: r.error ?? "job failed", value: r.value ?? null, ...(r.logs ? { logs: r.logs } : {}) }, true);
    const rec = (r.value !== null && typeof r.value === "object" && !Array.isArray(r.value)) ? r.value as Record<string, unknown> : {};
    let targetPath = (typeof rec.path === "string" && rec.path) || (typeof a.path === "string" ? a.path : undefined)
      || (typeof a.targetPath === "string" ? a.targetPath : undefined) || (typeof a.target === "string" ? a.target : undefined);
    if (!targetPath && action === "create") {
      const parent = (typeof a.parentPath === "string" ? a.parentPath : typeof a.parent === "string" ? a.parent : undefined);
      if (parent) targetPath = typeof a.name === "string" && a.name ? `${parent}.${a.name}` : parent;
    }
    let recorded = false;
    let undoId: string | null = null;
    let caveat: string | undefined;
    if (typeof targetPath === "string" && targetPath.length > 0) {
      try {
        const clientKey = resolveClientKey(bridgeLike, client) ?? effectiveClientKey(a);
        if (action === "set_properties") {
          // Loader returns before-values two ways: top-level `before` map and
          // per-property `properties[k].before`. Prefer the top-level map;
          // fall back to deriving the map from per-property entries.
          const beforeRaw = (rec.before !== undefined ? rec.before : rec.beforeProperties !== undefined ? rec.beforeProperties : undefined);
          let before = (beforeRaw !== null && typeof beforeRaw === "object" && !Array.isArray(beforeRaw) && Object.keys(beforeRaw as Record<string, unknown>).length > 0)
            ? beforeRaw as Record<string, unknown>
            : undefined;
          if (before === undefined && rec.properties !== null && typeof rec.properties === "object" && !Array.isArray(rec.properties)) {
            const derived: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(rec.properties as Record<string, unknown>)) {
              if (v !== null && typeof v === "object" && !Array.isArray(v) && (v as Record<string, unknown>).before !== undefined) {
                derived[k] = (v as Record<string, unknown>).before;
              }
            }
            if (Object.keys(derived).length > 0) before = derived;
          }
          if (before === undefined) caveat = "loader returned no before-values for this set_properties; ledger recorded after-values only, so instance_undo cannot restore prior values for this entry";
          const entry = undoLedger.record({
            tool: "instance_set_properties", clientKey, targetPath, action,
            ...(before !== undefined ? { before } : {}),
            after: a.properties ?? rec.after ?? rec.results,
          });
          recorded = true; undoId = entry.id;
        } else if (action === "create") {
          const entry = undoLedger.record({
            tool: "instance_create", clientKey, targetPath, action,
            after: { className: rec.className ?? a.className, name: rec.name ?? a.name, parentPath: a.parentPath ?? a.parent, properties: a.properties },
            ...(typeof (rec.className ?? a.className) === "string" ? { createdClass: String(rec.className ?? a.className) } : {}),
          });
          recorded = true; undoId = entry.id;
        } else {
          const before: Record<string, unknown> = {
            className: rec.className, name: rec.name, path: targetPath,
            ...(parentPathOf(targetPath) ? { parentPath: parentPathOf(targetPath) } : {}),
            ...(typeof rec.name === "string" ? { properties: { Name: rec.name } } : {}),
          };
          const entry = undoLedger.record({
            tool: "instance_destroy", clientKey, targetPath, action, before,
            ...(typeof rec.className === "string" ? { createdClass: rec.className } : {}),
          });
          recorded = true; undoId = entry.id;
          caveat = "undo of destroy recreates className under the recorded parent with Name only (best-effort); children and other properties are not restored";
        }
      } catch { recorded = false; }
    }
    clearTreeSnapshotCache();
    return textResult({
      ok: true, value: r.value ?? null, ...(r.logs ? { logs: r.logs } : {}),
      undoId, undo: { recorded, ...(caveat ? { caveat } : {}) },
      ...(caveat ? { undoCaveat: caveat } : {}),
    });
  }
  regTool("instance_set_properties", {
    description: "Set properties on one instance via the loader (instance_set_properties job; per-key results). The loader captures before-values client-side (top-level `before` map + per-property `properties[k].before`, read before each write); on success those before-values plus after-values are recorded in the server undo ledger so instance_undo restores prior values. A caveat is returned only when the loader returns no before-values.",
    inputSchema: { path: str, targetPath: str, target: str, name: str, className: str, rootPath: str, properties: z.unknown().optional(), confirm: z.boolean().optional(), ...jobArgs },
  }, async (a: Args) => mutationTool("instance_set_properties", "set_properties", a));
  regTool("instance_create", {
    description: "Create an instance of className under parentPath via the loader (instance_create job; optional name/properties, parented last). On success recorded in the undo ledger (undo destroys it).",
    inputSchema: { className: z.string(), parentPath: str, parent: str, name: str, properties: z.unknown().optional(), confirm: z.boolean().optional(), ...jobArgs },
  }, async (a: Args) => mutationTool("instance_create", "create", a));
  regTool("instance_destroy", {
    description: "Destroy one instance by path via the loader (instance_destroy job; refuses the DataModel root). On success recorded in the undo ledger with className/name/parent (undo recreates best-effort: class + Name only, no children).",
    inputSchema: { path: str, targetPath: str, target: str, confirm: z.boolean().optional(), ...jobArgs },
  }, async (a: Args) => mutationTool("instance_destroy", "destroy", a));
  regTool("instance_undo", {
    description: "Undo the newest recorded instance mutation for the effective/explicit client (UndoLedger.undoLast) by executing its inverse through the loader: set_properties restores before-values (empty when the loader recorded none), create->destroy, destroy->create (className+parent+Name best-effort; children not restored). The ledger entry is consumed even if the inverse job fails.",
    inputSchema: { client: str, timeoutMs: num, confirm: z.boolean().optional() },
  }, async (a: Args) => {
    const explicit = clientOf(a);
    const timeoutMs = typeof a.timeoutMs === "number" ? a.timeoutMs : 30_000;
    const filterKey = resolveClientKey(bridgeLike, explicit) ?? undefined;
    const peek = undoLedger.list().find((e) => filterKey === undefined || e.clientKey === filterKey)
      ?? (explicit === undefined ? undoLedger.list()[0] : undefined);
    if (!peek) {
      return textResult({ ok: false, error: `no undo entry recorded${filterKey ? ` for client ${filterKey}` : ""}`, code: "nothing_to_undo", inverse: null }, true);
    }
    const spec = undoLedger.undoLast(peek.clientKey) ?? undoLedger.undoLast();
    if (!spec) return textResult({ ok: false, error: "no undo entry recorded", code: "nothing_to_undo", inverse: null }, true);
    let kind: string; let payload: Args;
    if (spec.action === "set_properties") {
      kind = "instance_set_properties";
      payload = { path: spec.targetPath, properties: spec.properties ?? {} };
    } else if (spec.action === "destroy") {
      kind = "instance_destroy";
      payload = { path: spec.targetPath };
    } else {
      kind = "instance_create";
      const before = (peek.before !== null && typeof peek.before === "object" && !Array.isArray(peek.before)) ? peek.before as Record<string, unknown> : {};
      const props: Record<string, unknown> = {};
      if (before.properties !== null && typeof before.properties === "object" && !Array.isArray(before.properties)) Object.assign(props, before.properties as Record<string, unknown>);
      else if (typeof before.name === "string") props.Name = before.name;
      payload = {
        className: spec.className ?? (typeof before.className === "string" ? before.className : "Folder"),
        parentPath: (typeof before.parentPath === "string" ? before.parentPath : undefined) ?? parentPathOf(spec.targetPath) ?? "game.Workspace",
        name: lastSegmentOf(spec.targetPath),
        ...(Object.keys(props).length > 0 ? { properties: props } : {}),
      };
    }
    let r: Awaited<ReturnType<typeof submitTargeted>>;
    try {
      r = await submitTargeted(kind, payload, timeoutMs, explicit);
    } catch (e) { return routeErrorResult(e); }
    if (!r.ok) {
      return textResult({ ok: false, error: r.error ?? "undo job failed", code: "job_failed", inverse: spec, undoneTool: peek.tool, undoId: peek.id, value: r.value ?? null }, true);
    }
    clearTreeSnapshotCache();
    return textResult({
      ok: true, inverse: spec, undoneTool: peek.tool, undoId: peek.id,
      ...(spec.action === "create" ? { caveat: "destroy-undo recreates className under its parent with Name/properties best-effort only; children and other properties are not restored" } : {}),
      ...(spec.action === "set_properties" && peek.before === undefined ? { caveat: "no before-values were recorded for this set_properties entry (loader returned none); inverse properties may be empty" } : {}),
      value: r.value ?? null, ...(r.logs ? { logs: r.logs } : {}),
    });
  });

  regTool("host_close_roblox", {
    description: "Gracefully close a Roblox client by pid (CloseMainWindow + bounded wait; never force-kills). Windows host tool.",
    inputSchema: { pid: z.number(), waitMs: num, confirm: z.boolean().optional() },
  }, async (a: Args) => {
    if (typeof a.pid !== "number") return errResult("host_close_roblox requires pid (number)", "invalid_argument");
    return hostCall(() => hostCloseFn(a.pid as number, { waitMs: typeof a.waitMs === "number" ? a.waitMs : undefined }));
  });

  // --- world_to_screen (server-side projection; camera supplied or fetched) ---
  function toVec3(v: unknown): Vec3Like | undefined {
    if (Array.isArray(v) && v.length >= 3) return { x: Number(v[0]), y: Number(v[1]), z: Number(v[2]) };
    if (v !== null && typeof v === "object") {
      const r = v as Record<string, unknown>;
      const x = Number(r.x ?? r.X); const y = Number(r.y ?? r.Y); const z = Number(r.z ?? r.Z);
      if ([x, y, z].every((n) => Number.isFinite(n))) return { x, y, z };
    }
    return undefined;
  }
  function normalizeCamera(raw: unknown): CameraCFrameLike | undefined {
    if (raw === null || typeof raw !== "object") return undefined;
    let r = raw as Record<string, unknown>;
    // game_info camera shape: {cframe: serialized CFrame, position: serialized Vector3}
    const cf = (r.cframe ?? r.CFrame) as Record<string, unknown> | undefined;
    if (cf && typeof cf === "object" && (r.position === undefined || Array.isArray(cf.components))) {
      r = { ...cf, ...(r.position !== undefined ? { position: r.position } : {}) };
    }
    const comps = Array.isArray(r.components) ? (r.components as unknown[]).map(Number) : undefined;
    if (comps && comps.length >= 12 && comps.every((n) => Number.isFinite(n))) {
      return {
        position: toVec3(r.position) ?? { x: comps[0], y: comps[1], z: comps[2] },
        matrixRows: [
          { x: comps[3], y: comps[4], z: comps[5] },
          { x: comps[6], y: comps[7], z: comps[8] },
          { x: comps[9], y: comps[10], z: comps[11] },
        ],
      };
    }
    const position = toVec3(r.position) ?? toVec3({ x: r.x, y: r.y, z: r.z });
    if (!position) return undefined;
    const look = toVec3(r.lookVector ?? r.look ?? r.forward);
    const right = toVec3(r.rightVector ?? r.right);
    const up = toVec3(r.upVector ?? r.up);
    const rowsRaw = Array.isArray(r.matrixRows) ? (r.matrixRows as unknown[]).map(toVec3) : undefined;
    const matrixRows = rowsRaw && rowsRaw.length === 3 && rowsRaw.every(Boolean) ? (rowsRaw as Vec3Like[]) : undefined;
    return { position, ...(look ? { lookVector: look } : {}), ...(right ? { rightVector: right } : {}), ...(up ? { upVector: up } : {}), ...(matrixRows ? { matrixRows } : {}) };
  }
  function toScreenPoint(v: unknown): { x: number; y: number } | undefined {
    if (Array.isArray(v) && v.length >= 2) {
      const x = Number(v[0]); const y = Number(v[1]);
      return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : undefined;
    }
    if (v !== null && typeof v === "object") {
      const r = v as Record<string, unknown>;
      const x = Number(r.x ?? r.X ?? r.screenX); const y = Number(r.y ?? r.Y ?? r.screenY);
      if (Number.isFinite(x) && Number.isFinite(y)) return { x, y };
    }
    return undefined;
  }
  // Camera/viewport/fov resolution shared by world_to_screen and
  // screen_to_world: explicit args win, anything missing is filled from one
  // game_info job (camera, camera.viewport, camera.fovY) with fovY defaulting
  // to 70. Returns resolved inputs or the typed failure body the caller
  // surfaces verbatim, so both directions fail identically.
  type ProjectionInputs =
    | { ok: true; camera: CameraCFrameLike; cameraSource: string; width: number; height: number; viewportSource: string; fovY: number; fovSource: string; infoValue: unknown }
    | { ok: false; result: ToolResult };
  async function resolveProjectionInputs(a: Args, toolName: string): Promise<ProjectionInputs> {
    const vpRaw = (a.viewport !== null && typeof a.viewport === "object") ? a.viewport as Record<string, unknown> : {};
    let width = Number(vpRaw.w ?? vpRaw.width);
    let height = Number(vpRaw.h ?? vpRaw.height);
    let viewportSource = "arg";
    let fovY = typeof a.fovY === "number" ? a.fovY : typeof a.fovYDegrees === "number" ? a.fovYDegrees : 70;
    let fovSource = typeof a.fovY === "number" ? "arg:fovY" : typeof a.fovYDegrees === "number" ? "arg:fovYDegrees" : "default";
    let camera = normalizeCamera(a.camera ?? a.cameraCFrame);
    let cameraSource = "arg";
    let infoValue: unknown = null;
    const needCamera = !camera;
    const needViewport = !(width > 0) || !(height > 0);
    if (needCamera || needViewport) {
      const timeoutMs = typeof a.timeoutMs === "number" ? a.timeoutMs : 30_000;
      let r: Awaited<ReturnType<typeof submitTargeted>>;
      try { r = await submitTargeted("game_info", {}, timeoutMs, clientOf(a)); } catch (e) { return { ok: false, result: routeErrorResult(e) }; }
      if (!r.ok) {
        return {
          ok: false,
          result: textResult({ ok: false, error: r.error ?? "game_info job failed (needed for camera/viewport)", code: "job_failed", value: r.value ?? null }, true),
        };
      }
      infoValue = r.value ?? null;
      const info = (infoValue !== null && typeof infoValue === "object" && !Array.isArray(infoValue)) ? infoValue as Record<string, unknown> : {};
      const camObj = (info.camera !== null && typeof info.camera === "object" && !Array.isArray(info.camera))
        ? info.camera as Record<string, unknown> : info;
      if (!camera) {
        camera = normalizeCamera(info.camera) ?? normalizeCamera(info);
        cameraSource = "game_info";
      }
      if (needViewport) {
        const ivpRaw = camObj.viewport ?? info.viewport;
        const ivp = (ivpRaw !== null && typeof ivpRaw === "object" && !Array.isArray(ivpRaw)) ? ivpRaw as Record<string, unknown> : {};
        const iw = Number(ivp.w ?? ivp.width);
        const ih = Number(ivp.h ?? ivp.height);
        if (iw > 0 && ih > 0) { width = iw; height = ih; viewportSource = "game_info"; }
      }
      if (fovSource === "default") {
        const rawFov = camObj.fovY ?? camObj.fieldOfView ?? camObj.FieldOfView ?? info.fovY ?? info.fieldOfView;
        if (typeof rawFov === "number" && Number.isFinite(rawFov) && rawFov > 0 && rawFov < 180) {
          fovY = rawFov; fovSource = "game_info";
        }
      }
    }
    if (!camera) {
      return {
        ok: false,
        result: textResult({ ok: false, error: "game_info returned no usable camera (position/axes/components missing)", code: "no_camera", value: infoValue }, true),
      };
    }
    if (!(width > 0) || !(height > 0)) {
      return {
        ok: false,
        result: errResult(`${toolName} requires viewport {w,h} (positive numbers) or a game_info camera.viewport`, "invalid_argument"),
      };
    }
    return { ok: true, camera, cameraSource, width, height, viewportSource, fovY, fovSource, infoValue };
  }
  regTool("world_to_screen", {
    description: "Project a world position [x,y,z] to screen pixels server-side (pure projection from a serialized CFrame camera: components/matrixRows/look+right+up or a game_info camera). Position-only calls are supported (MB-45): a missing camera, viewport, or fovY is filled from a game_info job (camera, camera.viewport {w|width,h|height}, camera.fovY/fieldOfView), with fovY defaulting to 70 when game_info has none. Response keeps flat x/y/behind keys and adds cameraSource/viewportSource/fovY/fovSource plus a stable value envelope.",
    inputSchema: {
      position: z.unknown().optional(), world: z.unknown().optional(),
      camera: z.unknown().optional(), cameraCFrame: z.unknown().optional(),
      viewport: z.unknown().optional(), fovY: num, fovYDegrees: num, ...jobArgs,
    },
  }, async (a: Args) => {
    const world = toVec3(a.position ?? a.world);
    if (!world) return errResult("world_to_screen requires position [x,y,z] (or {x,y,z})", "invalid_argument");
    const inputs = await resolveProjectionInputs(a, "world_to_screen");
    if (!inputs.ok) return inputs.result;
    try {
      const projected = projectWorldToScreen({ cameraCFrame: inputs.camera, fovYDegrees: inputs.fovY, viewport: { width: inputs.width, height: inputs.height }, world });
      const extras = { cameraSource: inputs.cameraSource, viewportSource: inputs.viewportSource, fovY: inputs.fovY, fovSource: inputs.fovSource, viewport: { width: inputs.width, height: inputs.height } };
      // additive stable value envelope while keeping the historical
      // flat x/y/behind/... keys for existing callers.
      return textResult({ ok: true, ...projected, ...extras, value: { ...projected, ...extras } });
    } catch (e) { return errResult(e instanceof Error ? e.message : String(e), "invalid_argument"); }
  });

  // --- screen_to_world (server-side inverse projection; camera supplied or fetched) ---
  regTool("screen_to_world", {
    description: "Cast a screen pixel to a world ray server-side (pure inverse of world_to_screen: origin is the camera position, direction the normalized view ray). Takes screen [x,y] or {x,y} (or screenX/screenY), a serialized CFrame camera (components/matrixRows/look+right+up, or a game_info camera) and viewport {w,h}; a missing camera, viewport or fovY is filled from a game_info job with fovY defaulting to 70, reported via cameraSource/viewportSource/fovY/fovSource. Optional distance (>=0) adds point = origin + direction*distance. Typed no_camera when neither the arg nor game_info yields a usable camera.",
    inputSchema: {
      screen: z.unknown().optional(), screenX: num, screenY: num,
      camera: z.unknown().optional(), cameraCFrame: z.unknown().optional(),
      viewport: z.unknown().optional(), fovY: num, fovYDegrees: num, distance: num, ...jobArgs,
    },
  }, async (a: Args) => {
    const point = toScreenPoint(a.screen);
    const screenX = point ? point.x : typeof a.screenX === "number" ? a.screenX : undefined;
    const screenY = point ? point.y : typeof a.screenY === "number" ? a.screenY : undefined;
    if (screenX === undefined || screenY === undefined || !Number.isFinite(screenX) || !Number.isFinite(screenY)) {
      return errResult("screen_to_world requires screen [x,y] (or {x,y}, or screenX/screenY)", "invalid_argument");
    }
    const inputs = await resolveProjectionInputs(a, "screen_to_world");
    if (!inputs.ok) return inputs.result;
    try {
      const ray = screenToWorldRay({
        screenX, screenY, cameraCFrame: inputs.camera, fovYDegrees: inputs.fovY,
        viewport: { width: inputs.width, height: inputs.height },
        ...(typeof a.distance === "number" ? { distance: a.distance } : {}),
      });
      const extras = { cameraSource: inputs.cameraSource, viewportSource: inputs.viewportSource, fovY: inputs.fovY, fovSource: inputs.fovSource, viewport: { width: inputs.width, height: inputs.height } };
      return textResult({ ok: true, ...ray, ...extras, value: { ...ray, ...extras } });
    } catch (e) { return errResult(e instanceof Error ? e.message : String(e), "invalid_argument"); }
  });

  // ---------------------------------------------------------------------------
  // FIX-8 wiring: remote_fire (loader job), watch_* (WatcherEngine over the
  // bridge), job_* (async JobRegistry wrapping the bridge), corpus search,
  // and saveinstance retrieval into the exports VFS.
  // ---------------------------------------------------------------------------

  regTool("remote_fire", {
    description: "FireServer RemoteEvent / InvokeServer RemoteFunction (invoke:true) via loader remote_fire. eventId replays path/args from RemoteShadowStore event (explicit path/args/invoke override). Invoke timeout loader-clamped; yielding→timedOut/pending. verify:true (targeted only) snapshots pre/post (executor_execute{diff} path)→verify:{accepted,summary,beforeId,afterId}; snapshot fail→verify:{error}, fire kept. causal:true (verify only, else ignored): pre-fire shadow-seq watermark, waits causalWindowMs (def 1500, clamp 250..5000), correlates post-watermark (epoch-ms→correlateResponses mode timestamp; else mode sequence, deltaMs null — shadow gameTime is os.clock s not epoch, noted in result); fail→verify.causal:{error}, rest kept.",
    inputSchema: { path: str, args: z.unknown().optional(), invoke: z.boolean().optional(), eventId: num, broadcast: z.boolean().optional(), verify: z.boolean().optional(), causal: z.boolean().optional(), causalWindowMs: num, timeoutMs: num, client: str },
  }, async (a: Args) => {
    let path = typeof a.path === "string" && a.path.length > 0 ? a.path : undefined;
    let args = a.args;
    let invoke = typeof a.invoke === "boolean" ? a.invoke : undefined;
    if (typeof a.eventId === "number") {
      const found = (shadowStore.query({ sinceId: a.eventId - 1, limit: 1 }) as StoredEvent[])
        .find((e) => e.id === a.eventId);
      if (!found) return textResult({ ok: false, error: `no shadow event with id ${a.eventId} in the RemoteShadowStore`, code: "not_found", eventId: a.eventId }, true);
      if (path === undefined) path = found.remotePath;
      if (args === undefined) args = found.args;
      if (invoke === undefined) invoke = found.remoteClass === "RemoteFunction";
    }
    if (path === undefined) return errResult("remote_fire requires path (or eventId)", "invalid_argument");
    const payload: Args = { path };
    if (args !== undefined) payload.args = args;
    if (invoke !== undefined) payload.invoke = invoke;
    const invokeTimeout = typeof a.timeoutMs === "number" ? a.timeoutMs : undefined;
    if (invokeTimeout !== undefined) payload.timeoutMs = invokeTimeout;
    const bridgeTimeout = invokeTimeout !== undefined ? Math.max(30_000, invokeTimeout + 5_000) : 30_000;
    const wantVerify = a.verify === true && a.broadcast !== true;
    const wantCausal = a.causal === true && wantVerify;
    const causalWindowMs = clampCausalWindowMs(a.causalWindowMs);
    let causalWatermark = 0;
    let causalFireAtMs = 0;
    if (wantCausal) {
      // Watermark BEFORE the fire: post-fire candidates are shadow arrivals after this seq.
      try { causalWatermark = shadowMaxSeq(shadowQueryAll()); } catch { causalWatermark = 0; }
    }
    let beforeSnap: Awaited<ReturnType<typeof captureSnapshot>> | null = null;
    if (wantVerify) {
      beforeSnap = await captureSnapshot({ depth: 3, maxNodes: 5000, withProps: true }, bridgeTimeout, clientOf(a), { respectCache: false });
    }
    if (wantCausal) causalFireAtMs = Date.now();
    const fireResult = a.broadcast === true
      ? await dispatchMulti("remote_fire", payload, bridgeTimeout)
      : await dispatch("remote_fire", payload, { timeoutMs: bridgeTimeout, client: clientOf(a) });
    if (!wantVerify) return fireResult;
    let fireBody: Record<string, unknown> = { ok: fireResult.isError !== true };
    try {
      const first = fireResult.content[0];
      if (first && first.type === "text") {
        const parsed = JSON.parse(first.text) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) fireBody = parsed;
      }
    } catch { /* keep synthesized body */ }
    const computeCausal = async (): Promise<Record<string, unknown>> => {
      try {
        await new Promise((r) => setTimeout(r, causalWindowMs));
        let rawList: unknown[] = [];
        try {
          const q = shadowStore.query({ sinceId: causalWatermark, limit: 500 });
          rawList = Array.isArray(q) ? q : [];
        } catch { rawList = []; }
        // Re-filter by seq in case a store/fake ignores sinceId.
        const post = rawList.filter((e) => {
          const s = shadowSeqOf(e);
          return s === undefined || s > causalWatermark;
        });
        const valRec = (fireBody.value !== null && typeof fireBody.value === "object" && !Array.isArray(fireBody.value))
          ? fireBody.value as Record<string, unknown> : null;
        const firedPathRaw = (valRec && typeof valRec.path === "string" && valRec.path) || (typeof fireBody.path === "string" && fireBody.path) || path;
        const firedRemote = firedPathRaw.split(".").filter((p) => p.length > 0).length > 0 ? firedPathRaw : firedPathRaw.split(".").pop() ?? firedPathRaw;
        const mapped = post.map((e) => shadowToFlowEvent(e)).filter((e) => e !== null);
        const hasUsableTs = mapped.some((e) => typeof e.t === "number");
        if (hasUsableTs) {
          const corr = correlateResponses({ remote: firedRemote, atMs: causalFireAtMs }, mapped, causalWindowMs);
          return { mode: "timestamp", fired: corr.fired, candidates: corr.candidates, windowMs: causalWindowMs, watermarkSeq: causalWatermark };
        }
        const firedLast = firedRemote.split(".").pop() ?? firedRemote;
        const candidates = mapped.map((e) => ({
          remote: e.remote,
          method: e.method,
          deltaMs: null,
          argsSummary: renderArgsLuau(e.args, 60),
          sameRemote: e.remote === firedRemote || (e.remote.split(".").pop() ?? e.remote) === firedLast,
        }));
        return {
          mode: "sequence",
          note: "shadow events lack usable epoch-ms timestamps (gameTime is os.clock seconds, not wall epoch); candidates are post-watermark arrivals in seq order with deltaMs null",
          fired: { remote: firedRemote, atMs: causalFireAtMs },
          candidates, windowMs: causalWindowMs, watermarkSeq: causalWatermark,
        };
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) };
      }
    };
    if (!beforeSnap || !beforeSnap.ok) {
      const causal = wantCausal ? await computeCausal() : undefined;
      return textResult({ ...fireBody, verify: { error: beforeSnap?.error ?? "before snapshot failed", ...(causal !== undefined ? { causal } : {}) } }, fireResult.isError === true);
    }
    const afterSnap = await captureSnapshot({ depth: 3, maxNodes: 5000, withProps: true }, bridgeTimeout, clientOf(a), { respectCache: false });
    if (!afterSnap.ok) {
      const causal = wantCausal ? await computeCausal() : undefined;
      return textResult({ ...fireBody, verify: { error: afterSnap.error ?? "after snapshot failed", ...(causal !== undefined ? { causal } : {}) } }, fireResult.isError === true);
    }
    const allChanges = diffJson(beforeSnap.value ?? null, afterSnap.value ?? null);
    const verifyField: Record<string, unknown> = {
      accepted: allChanges.length > 0,
      summary: { changeCount: allChanges.length, truncated: false },
      beforeId: beforeSnap.id ?? null,
      afterId: afterSnap.id ?? null,
      ...(wantCausal ? { causal: await computeCausal() } : {}),
    };
    return textResult({ ...fireBody, verify: verifyField }, fireResult.isError === true);
  });

  // --- Flow recorder / bookmarks / API lookup wiring ---
  regTool("flow_recorder", {
    description: "Loader flow_start/flow_events/flow_stop (ungated; flow_start soft-fails without hookmetamethod/getnamecallmethod). start installs, stop stops. events: flow_events(limit?,clear?)+summary digest. summary: clear:false, summary only (steps/counts/recipe). replay: clear:false→toReplayCode replay:{code,steps,skipped,notes}; execute:true runs via executor_execute internal path incl. preflight (block→preflight_blocked, nothing executed).",
    inputSchema: { action: z.enum(["start", "stop", "events", "summary", "replay"]), limit: num, clear: z.boolean().optional(), execute: z.boolean().optional(), timeoutMs: num, client: str, confirm: z.boolean().optional() },
  }, async (a: Args) => {
    const action = typeof a.action === "string" ? a.action : "";
    if (action !== "start" && action !== "stop" && action !== "events" && action !== "summary" && action !== "replay") {
      return errResult('flow_recorder action must be "start", "stop", "events", "summary", or "replay"', "invalid_argument");
    }
    const timeoutMs = typeof a.timeoutMs === "number" ? a.timeoutMs : 30_000;
    const kind = action === "start" ? "flow_start" : action === "stop" ? "flow_stop" : "flow_events";
    const payload: Args = {};
    if (kind === "flow_events") {
      if (typeof a.limit === "number") payload.limit = a.limit;
      if (action === "summary" || action === "replay") payload.clear = false;
      else if (typeof a.clear === "boolean") payload.clear = a.clear;
    }
    const result = await dispatch(kind, payload, { timeoutMs, client: clientOf(a) });
    if (action === "start" || action === "stop") return result;
    let body: Record<string, unknown> = { ok: result.isError !== true };
    try {
      const first = result.content[0];
      if (first && first.type === "text") {
        const parsed = JSON.parse(first.text) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed;
      }
    } catch { /* keep synthesized body */ }
    if (result.isError === true || body.ok === false) return result;
    const value = body.value;
    let events: unknown[] = [];
    if (Array.isArray(value)) events = value;
    else if (value !== null && typeof value === "object" && Array.isArray((value as Record<string, unknown>).events)) {
      events = (value as Record<string, unknown>).events as unknown[];
    } else if (Array.isArray(body.events)) events = body.events as unknown[];
    const summary = summarizeFlow(events);
    if (action === "replay") {
      const replay = toReplayCode(events);
      if (a.execute !== true) {
        return textResult({ ok: true, action, replay, count: events.length });
      }
      // Execute through the executor_execute internal path: same destructive-
      // pattern preflight helper (block semantics) before any execute job.
      const hits = preflightScan(replay.code);
      if (hits.length > 0) {
        return textResult({ ok: false, error: `preflight blocked flow_recorder replay: destructive pattern(s) matched: ${hits.join(", ")}`, code: "preflight_blocked", patterns: hits, preflightWarnings: hits, action, replay }, true);
      }
      const execResult = await dispatch("execute", { code: replay.code }, { timeoutMs, client: clientOf(a) });
      let execBody: Record<string, unknown> = { ok: execResult.isError !== true };
      try {
        const first = execResult.content[0];
        if (first && first.type === "text") {
          const parsed = JSON.parse(first.text) as Record<string, unknown>;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) execBody = parsed;
        }
      } catch { /* keep synthesized body */ }
      return textResult({ ...execBody, action, replay }, execResult.isError === true);
    }
    if (action === "summary") {
      const rec = (value !== null && typeof value === "object" && !Array.isArray(value)) ? value as Record<string, unknown> : {};
      return textResult({
        ok: true, action, summary,
        ...(typeof rec.recording === "boolean" ? { recording: rec.recording } : {}),
        count: typeof rec.count === "number" ? rec.count : summary.totalEvents,
      });
    }
    return textResult({ ...body, action, summary });
  });

  regTool("api_lookup", {
    description: "Server-side lookup over the curated Roblox API catalog (no client job). action:class{className} returns the class entry, action:member{className,member} returns one member, action:search{query,limit?} substring-searches the catalog. A miss returns ok:true with result:null and search suggestions (top 5).",
    inputSchema: { action: z.enum(["class", "member", "search"]), className: str, member: str, query: str, limit: num },
  }, async (a: Args) => {
    const action = typeof a.action === "string" ? a.action : "";
    const limit = typeof a.limit === "number" && Number.isFinite(a.limit) && a.limit > 0 ? Math.floor(a.limit) : 20;
    if (action === "class") {
      if (typeof a.className !== "string" || a.className.trim() === "") {
        return errResult("api_lookup class requires className (string)", "invalid_argument");
      }
      const entry = lookupClass(a.className);
      if (!entry) return textResult({ ok: true, action, result: null, suggestions: searchApi(a.className, 5) });
      return textResult({ ok: true, action, result: entry });
    }
    if (action === "member") {
      if (typeof a.className !== "string" || a.className.trim() === "") {
        return errResult("api_lookup member requires className (string)", "invalid_argument");
      }
      if (typeof a.member !== "string" || a.member.trim() === "") {
        return errResult("api_lookup member requires member (string)", "invalid_argument");
      }
      const entry = lookupClass(a.className);
      const found = lookupMember(a.className, a.member);
      if (!found) return textResult({ ok: true, action, result: null, suggestions: searchApi(a.member, 5) });
      return textResult({ ok: true, action, result: { className: entry?.className ?? a.className, ...found } });
    }
    if (action === "search") {
      if (typeof a.query !== "string" || a.query.trim() === "") {
        return errResult("api_lookup search requires query (string)", "invalid_argument");
      }
      return textResult({ ok: true, action, result: searchApi(a.query, limit) });
    }
    return errResult('api_lookup action must be "class", "member", or "search"', "invalid_argument");
  });

  regTool("bookmark", {
    description: "Save/list/goto/delete named CFrame bookmarks in the client via loader bookmark_save/list/goto/delete jobs (ungated like status_pill; pure Luau, loader errors honestly without a character/HumanoidRootPart). save/goto/delete require name.",
    inputSchema: { action: z.enum(["save", "list", "goto", "delete"]), name: str, timeoutMs: num, client: str },
  }, async (a: Args) => {
    const action = typeof a.action === "string" ? a.action : "";
    if (action !== "save" && action !== "list" && action !== "goto" && action !== "delete") {
      return errResult('bookmark action must be "save", "list", "goto", or "delete"', "invalid_argument");
    }
    if (action !== "list" && (typeof a.name !== "string" || a.name.trim() === "")) {
      return errResult(`bookmark ${action} requires name (non-empty string)`, "invalid_argument");
    }
    const timeoutMs = typeof a.timeoutMs === "number" ? a.timeoutMs : 30_000;
    const payload: Args = {};
    if (typeof a.name === "string") payload.name = a.name;
    try {
      const r = await submitTargeted(`bookmark_${action}`, payload, timeoutMs, clientOf(a));
      if (!r.ok) return textResult({ ok: false, error: r.error ?? "bookmark job failed", value: r.value, ...(r.logs ? { logs: r.logs } : {}) }, true);
      return textResult({ ok: true, action, value: r.value ?? null, ...(r.logs ? { logs: r.logs } : {}) });
    } catch (e) { return routeErrorResult(e); }
  });

  regTool("watch_start", {
    description: "Start a persistent server-side watcher (WatcherEngine) that polls a loader job on an interval: property_change (path+property), predicate (Luau code), or remote_activity. First poll is the baseline; watch_events drains change/sample/error events. Poll errors surface as collapsed error events. Returns watcherId.",
    inputSchema: { type: z.string(), path: str, property: str, code: str, intervalMs: num, timeoutMs: num, client: str, clientKey: str, resumeOnRestart: z.boolean().optional() },
  }, async (a: Args) => {
    // WatcherSpec keys exactly: type/path/property/code/intervalMs/clientKey/
    // timeoutMs/resumeOnRestart (tool arg `client` or `clientKey` -> clientKey).
    // Unknown keys are rejected typed rather than silently dropped.
    const WATCH_KEYS = new Set(["type", "path", "property", "code", "intervalMs", "timeoutMs", "client", "clientKey", "resumeOnRestart"]);
    const unknownKey = Object.keys(a).find((k) => !WATCH_KEYS.has(k));
    if (unknownKey !== undefined) return errResult(`watch_start: unknown argument "${unknownKey}" (allowed: ${[...WATCH_KEYS].join(", ")})`, "invalid_argument");
    if (a.type !== "property_change" && a.type !== "predicate" && a.type !== "remote_activity") {
      return errResult('watch_start: type must be "property_change", "predicate", or "remote_activity"', "invalid_argument");
    }
    for (const f of ["path", "property", "code", "client", "clientKey"] as const) {
      if (a[f] !== undefined && typeof a[f] !== "string") return errResult(`watch_start: ${f} must be a string`, "invalid_argument");
    }
    if (a.intervalMs !== undefined && !(typeof a.intervalMs === "number" && Number.isFinite(a.intervalMs))) return errResult("watch_start: intervalMs must be a number", "invalid_argument");
    if (a.timeoutMs !== undefined && !(typeof a.timeoutMs === "number" && Number.isFinite(a.timeoutMs))) return errResult("watch_start: timeoutMs must be a number", "invalid_argument");
    if (a.resumeOnRestart !== undefined && typeof a.resumeOnRestart !== "boolean") return errResult("watch_start: resumeOnRestart must be a boolean", "invalid_argument");
    try {
      // Server-side tool (listed pre-connect): refuse clearly when no executor
      // is connected rather than starting a watcher that can only emit errors.
      // Bridges that cannot report clients are left to the engine's own poll
      // error events.
      const connected = bridgeClientsOf(bridgeLike) ?? [];
      if (connected.length === 0 && bridgeStatusKey(bridgeLike) === null) {
        return errResult("no client connected: watch_start needs a connected executor to poll", "no_client");
      }
      const spec: WatcherSpec = { type: a.type as WatcherSpec["type"] };
      if (typeof a.path === "string") spec.path = a.path;
      if (typeof a.property === "string") spec.property = a.property;
      if (typeof a.code === "string") spec.code = a.code;
      if (typeof a.intervalMs === "number") spec.intervalMs = a.intervalMs;
      const client = clientOf(a) ?? (typeof a.clientKey === "string" && a.clientKey.length > 0 ? a.clientKey : undefined);
      if (client !== undefined) spec.clientKey = client;
      if (typeof a.timeoutMs === "number") spec.timeoutMs = a.timeoutMs;
      if (typeof a.resumeOnRestart === "boolean") spec.resumeOnRestart = a.resumeOnRestart;
      const { watcherId } = watcherEngine.start(spec);
      return textResult({ ok: true, watcherId, id: watcherId });
    } catch (e) { return codedErrorResult(e); }
  });

  regTool("watch_stop", {
    description: "Stop a watcher by id (clears its poll interval; in-flight poll discarded). Returns stopped:false when unknown/already stopped.",
    inputSchema: { id: str, watcherId: str },
  }, async (a: Args) => {
    const id = typeof a.id === "string" ? a.id : typeof a.watcherId === "string" ? a.watcherId : undefined;
    if (id === undefined) return errResult("watch_stop requires id", "invalid_argument");
    try {
      const stopped = watcherEngine.stop(id);
      return textResult({ ok: true, id, watcherId: id, stopped });
    } catch (e) { return codedErrorResult(e); }
  });

  regTool("watch_events", {
    description: "Drain retained events for a watcher (oldest-first; sinceId exclusive, limit caps). truncated:true when the ring evicted events at/below the window.",
    inputSchema: { id: str, watcherId: str, sinceId: num, limit: num },
  }, async (a: Args) => {
    const id = typeof a.id === "string" ? a.id : typeof a.watcherId === "string" ? a.watcherId : undefined;
    if (id === undefined) return errResult("watch_events requires id", "invalid_argument");
    try {
      const opts: { sinceId?: number; limit?: number } = {};
      if (typeof a.sinceId === "number") opts.sinceId = a.sinceId;
      if (typeof a.limit === "number") opts.limit = a.limit;
      const res = watcherEngine.events(id, opts);
      return textResult({ ok: true, id, watcherId: id, events: res.events, count: res.events.length, truncated: res.truncated });
    } catch (e) { return codedErrorResult(e); }
  });

  regTool("watch_list", {
    description: "List all watchers (running and stopped) with type/status/event count/lastPollAt/lastError from the WatcherEngine.",
    inputSchema: {},
  }, async () => {
    try {
      const watchers = watcherEngine.list();
      return textResult({ ok: true, watchers, count: watchers.length });
    } catch (e) { return codedErrorResult(e); }
  });

  regTool("job_start", {
    description: "Start an async bridge job without awaiting it (JobRegistry over submitJob): kind must be a known loader HANDLERS kind (see LOADER_JOB_KINDS in src/tools.ts; unknown kinds fail typed with code unknown_job_kind before dispatch), payload is the loader payload. Optional steps runs a sequential compound job (<=20 steps, per-step clientKey override; stopOnError stops at first failed step, default continue-on-error); delayMs (0..600000) schedules launch (status scheduled until it fires; job_status exposes steps/scheduledFor/delayMs). Returns {jobId, status} immediately; poll job_status. Cancel semantics are abandon-only (see job_cancel).",
    inputSchema: {
      kind: z.string().optional(), payload: z.unknown().optional(), timeoutMs: num, client: str,
      steps: z.array(z.object({ kind: z.string(), payload: z.unknown().optional(), clientKey: str })).optional(),
      stopOnError: z.boolean().optional(), delayMs: z.number().optional(),
    },
  }, async (a: Args) => {
    const hasSteps = Array.isArray(a.steps) && a.steps.length > 0;
    if (!hasSteps && (typeof a.kind !== "string" || a.kind.length === 0)) return errResult("job_start requires kind (non-empty string) or non-empty steps", "invalid_argument");
    if (typeof a.kind === "string" && a.kind.length > 0 && !LOADER_JOB_KIND_SET.has(a.kind)) {
      return textResult({ ok: false, error: `job_start: unknown job kind "${a.kind}" (not a loader HANDLERS kind)`, code: "unknown_job_kind", kind: a.kind, knownKinds: LOADER_JOB_KINDS }, true);
    }
    if (hasSteps) {
      for (let i = 0; i < (a.steps as unknown[]).length; i++) {
        const sk = (a.steps as Array<{ kind?: unknown }>)[i]?.kind;
        if (typeof sk === "string" && sk.length > 0 && !LOADER_JOB_KIND_SET.has(sk)) {
          return textResult({ ok: false, error: `job_start: unknown job kind "${sk}" at step ${i} (not a loader HANDLERS kind)`, code: "unknown_job_kind", kind: sk, stepIndex: i, knownKinds: LOADER_JOB_KINDS }, true);
        }
      }
    }
    // Additive pre-dispatch validation (registry also validates, but reject here before any dispatch).
    if (a.delayMs !== undefined && (typeof a.delayMs !== "number" || !Number.isFinite(a.delayMs) || a.delayMs < 0 || a.delayMs > 600000)) {
      return textResult({ ok: false, error: "job_start: delayMs must be a number in 0..600000", code: "invalid_argument", delayMs: a.delayMs }, true);
    }
    if (a.steps !== undefined && (!Array.isArray(a.steps) || a.steps.length > 20)) {
      return textResult({ ok: false, error: "job_start: steps must be an array of at most 20 steps", code: "invalid_argument" }, true);
    }
    if (Array.isArray(a.steps)) {
      for (const s of a.steps as unknown[]) {
        if (!s || typeof s !== "object" || typeof (s as { kind?: unknown }).kind !== "string" || !(s as { kind: string }).kind) {
          return textResult({ ok: false, error: "job_start: each step requires a non-empty kind (string)", code: "invalid_argument" }, true);
        }
      }
    }
    try {
      const opts: { clientKey?: string; timeoutMs?: number; steps?: JobStep[]; stopOnError?: boolean; delayMs?: number } = {};
      const client = clientOf(a);
      if (client !== undefined) opts.clientKey = client;
      if (typeof a.timeoutMs === "number") opts.timeoutMs = a.timeoutMs;
      if (Array.isArray(a.steps)) {
        opts.steps = (a.steps as Array<{ kind: string; payload?: unknown; clientKey?: string }>).map((s) => {
          const step: JobStep = { kind: s.kind };
          if ("payload" in s) step.payload = s.payload;
          if (typeof s.clientKey === "string" && s.clientKey.length > 0) step.clientKey = s.clientKey;
          return step;
        });
      }
      if (typeof a.stopOnError === "boolean") opts.stopOnError = a.stopOnError;
      if (typeof a.delayMs === "number") opts.delayMs = a.delayMs;
      const effectiveKind = (typeof a.kind === "string" && a.kind.length > 0) ? a.kind : (a.steps as Array<{ kind: string }>)[0].kind;
      const { jobId } = jobRegistry.start(effectiveKind, a.payload ?? {}, opts);
      const rec = (() => { try { return jobRegistry.status(jobId); } catch { return null; } })() as unknown as Record<string, unknown> | null;
      const createdAt = typeof rec?.createdAt === "number" ? rec.createdAt : null;
 // scheduled jobs expose startedAt:null until launch; immediate jobs
      // have startedAt===createdAt. Compound jobs carry compound/stepCount.
      const startedAt = rec?.startedAt === null ? null : typeof rec?.startedAt === "number" ? rec.startedAt : null;
      const compound = rec?.compound === true || hasSteps;
      const stepCount = typeof rec?.stepCount === "number" ? rec.stepCount : (hasSteps ? (a.steps as unknown[]).length : undefined);
      return textResult({
        ok: true, jobId, status: rec?.status ?? "running", kind: effectiveKind,
        createdAt, startedAt,
        ...(compound ? { compound: true, ...(stepCount !== undefined ? { stepCount } : {}) } : {}),
        ...(rec?.scheduledFor !== undefined ? { scheduledFor: rec.scheduledFor } : {}),
        ...(rec?.delayMs !== undefined ? { delayMs: rec.delayMs } : {}),
      });
    } catch (e) { return codedErrorResult(e); }
  });

  regTool("job_status", {
    description: "Poll an async job started by job_start: returns the registry record (status running|done|failed|cancelled|scheduled, result/error when settled, truncated flag when capped, plus steps/scheduledFor/delayMs for compound/scheduled jobs). wait:true long-polls via registry waitFor bounded by timeoutMs (clamp 250..30000, default 15000) and returns the settled/current record; absent wait returns immediately as before.",
    inputSchema: { jobId: z.string(), wait: z.boolean().optional(), timeoutMs: num },
  }, async (a: Args) => {
    if (typeof a.jobId !== "string" || a.jobId.length === 0) return errResult("job_status requires jobId", "invalid_argument");
    try {
      let rec: JobRecord | null;
      if (a.wait === true) {
        const bound = typeof a.timeoutMs === "number" && Number.isFinite(a.timeoutMs)
          ? Math.min(30_000, Math.max(250, Math.floor(a.timeoutMs))) : 15_000;
        if (typeof jobRegistry.waitFor === "function") {
          try {
            rec = await jobRegistry.waitFor(a.jobId, bound);
          } catch (e) {
            const code = (e as { code?: unknown } | null)?.code;
            if (code === "not_found") return textResult({ ok: false, error: `unknown job "${a.jobId}"`, code: "not_found", jobId: a.jobId }, true);
            throw e;
          }
        } else {
          rec = jobRegistry.status(a.jobId);
        }
      } else {
        rec = jobRegistry.status(a.jobId);
      }
      if (rec === null) return textResult({ ok: false, error: `unknown job "${a.jobId}"`, code: "not_found", jobId: a.jobId }, true);
      // Clone steps so callers cannot mutate registry-internal arrays via the returned record.
      const cloned: JobRecord = { ...rec, ...(rec.steps !== undefined ? { steps: rec.steps.map((s) => ({ ...s })) } : {}) };
      const extra: Record<string, unknown> = {};
      // Design §5.4: surface the latest saveinstance progress snapshot captured
      // from loader /log messages for running/settled export jobs.
      if (cloned.kind === "saveinstance_export" || cloned.kind === "saveinstance_export_chunk") {
        const findExportId = (v: unknown, depth: number): string | undefined => {
          if (depth > 4 || v === null || typeof v !== "object") return undefined;
          if (Array.isArray(v)) {
            for (const item of v) { const id = findExportId(item, depth + 1); if (id !== undefined) return id; }
            return undefined;
          }
          const r = v as Record<string, unknown>;
          if (typeof r.exportId === "string" && r.exportId.length > 0) return r.exportId;
          for (const k of ["value", "result", "payload", "steps"]) {
            if (r[k] !== undefined) { const id = findExportId(r[k], depth + 1); if (id !== undefined) return id; }
          }
          return undefined;
        };
        const exportId = findExportId(cloned.result, 0) ?? findExportId(cloned.steps, 0);
        if (exportId !== undefined) {
          try {
            const get = (bridge as unknown as { getSaveinstanceProgress?: (id: string) => Record<string, unknown> | undefined }).getSaveinstanceProgress;
            const progress = typeof get === "function" ? get.call(bridge, exportId) : undefined;
            if (progress !== undefined) { extra.progress = progress; extra.exportId = exportId; }
          } catch { /* progress is additive */ }
        }
      }
      return textResult({ ok: true, ...cloned, ...extra });
    } catch (e) { return codedErrorResult(e); }
  });

  regTool("job_cancel", {
    description: "Abandon an async job by registry id: marks the record cancelled and ignores its late settlement; the underlying bridge promise is NOT aborted and the Luau thread may still run to completion client-side (best-effort cooperative job_cancel is fired, not reliable). MB-52: uses registry.cancelOutcome and returns code cancelled|already_terminal|not_found with cancelled:false and status:null for unknown ids (same typed not_found shape as job_status).",
    inputSchema: { jobId: z.string() },
  }, async (a: Args) => {
    if (typeof a.jobId !== "string" || a.jobId.length === 0) return errResult("job_cancel requires jobId", "invalid_argument");
    try {
      const outcome = typeof jobRegistry.cancelOutcome === "function"
        ? jobRegistry.cancelOutcome(a.jobId)
        : (() => { const cancelled = jobRegistry.cancel(a.jobId); const rec = jobRegistry.status(a.jobId); return { cancelled, code: cancelled ? "cancelled" : (rec ? "already_terminal" : "not_found"), status: rec?.status ?? null, jobId: a.jobId }; })();
      return textResult({
        ok: outcome.code !== "not_found",
        jobId: a.jobId, cancelled: outcome.cancelled, code: outcome.code, status: outcome.status,
        ...(outcome.code === "not_found" ? { error: `unknown job "${a.jobId}"` } : {}),
      });
    } catch (e) { return codedErrorResult(e); }
  });

  regTool("scripts_search_corpus", {
    description: "Search server-side ScriptCorpus (.roblox-mcp/corpus VFS; scripts_harvest-filled). substring(def,searchDetailed): 1 hit/matching line (placeId/path/1-based line/snippet/matches), cap effectiveLimit (def 20, max 200); always totalHits,truncated,limitRequested,effectiveLimit,limitClamped,scannedBytes,scanTruncated. Empty query/missing corpus-or-place→invalid_argument/no_corpus (every mode). semantic: TF-IDF searchSemantic, hits{score,matchedTerms}. constants: searchConstants distinct stored strings, hits{score,matchedConstants}.",
    inputSchema: { query: z.string(), placeId: z.union([z.string(), z.number()]).optional(), limit: num, timeoutMs: num, client: str, mode: z.enum(["substring", "semantic", "constants"]).optional() },
  }, async (a: Args) => {
    if (typeof a.query !== "string") return errResult("scripts_search_corpus requires query (string)", "invalid_argument");
    const bad = limitInvalid("scripts_search_corpus", a.limit);
    if (bad) return bad;
    try {
      const opts: { query: string; placeId?: string; limit?: number } = { query: a.query };
      if (typeof a.placeId === "string" && a.placeId.length > 0) opts.placeId = a.placeId;
      else if (typeof a.placeId === "number") opts.placeId = String(a.placeId);
      if (typeof a.limit === "number") opts.limit = a.limit;
      if (a.mode === "semantic" || a.mode === "constants") {
        const mode = a.mode;
        // MB-31 parity: every mode types empty query / missing corpus instead
        // of returning an indistinguishable ok:true empty array.
        if (a.query.trim().length === 0) {
          return textResult({ ok: false, error: "scripts_search_corpus: query must be a non-empty string", code: "invalid_argument", query: a.query, mode, ...(opts.placeId !== undefined ? { placeId: opts.placeId } : {}) }, true);
        }
        const hasCorpusFn = (corpus as unknown as { hasCorpus?: unknown }).hasCorpus;
        if (typeof hasCorpusFn === "function") {
          let has = true;
          try {
            has = await (hasCorpusFn as (placeId?: string) => Promise<boolean>).call(corpus, opts.placeId);
          } catch (e) {
            const code = (e as { code?: unknown } | null)?.code;
            if (code === "invalid_arg") {
              return textResult({ ok: false, error: `scripts_search_corpus: ${e instanceof Error ? e.message : String(e)}`, code: "invalid_argument", query: a.query, mode, ...(opts.placeId !== undefined ? { placeId: opts.placeId } : {}) }, true);
            }
            return codedErrorResult(e);
          }
          if (!has) {
            return textResult({
              ok: false, code: "no_corpus",
              error: opts.placeId !== undefined
                ? `scripts_search_corpus: no corpus entries for place ${opts.placeId} (harvest or store scripts first)`
                : "scripts_search_corpus: no corpus entries stored (harvest or store scripts first)",
              query: a.query, mode, ...(opts.placeId !== undefined ? { placeId: opts.placeId } : {}),
            }, true);
          }
        }
      }
      if (a.mode === "semantic") {
        const searchSemantic = (corpus as unknown as { searchSemantic?: unknown }).searchSemantic;
        if (typeof searchSemantic !== "function") {
          return textResult({ ok: false, error: "scripts_search_corpus semantic mode unavailable: corpus has no searchSemantic()", code: "semantic_unavailable", query: a.query, mode: "semantic" }, true);
        }
        const hits = await (searchSemantic as (q: string, o: { placeId?: string; limit?: number }) => Promise<unknown[]>).call(corpus, a.query, {
          ...(opts.placeId !== undefined ? { placeId: opts.placeId } : {}),
          ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
        });
        const arr = Array.isArray(hits) ? hits : [];
        return textResult({ ok: true, query: a.query, mode: "semantic", hits: arr, count: arr.length });
      }
      if (a.mode === "constants") {
        const searchConstants = (corpus as unknown as { searchConstants?: unknown }).searchConstants;
        if (typeof searchConstants !== "function") {
          return textResult({ ok: false, error: "scripts_search_corpus constants mode unavailable: corpus has no searchConstants()", code: "constants_unavailable", query: a.query, mode: "constants" }, true);
        }
        const hits = await (searchConstants as (q: string, o: { placeId?: string; limit?: number }) => Promise<unknown[]>).call(corpus, a.query, {
          ...(opts.placeId !== undefined ? { placeId: opts.placeId } : {}),
          ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
        });
        const arr = Array.isArray(hits) ? hits : [];
        return textResult({ ok: true, query: a.query, mode: "constants", hits: arr, count: arr.length });
      }
 // default substring mode uses corpus.searchDetailed when available
      // so truncation/limit clamp/no-corpus/empty-query are never silent.
      const searchDetailed = (corpus as unknown as { searchDetailed?: unknown }).searchDetailed;
      if (typeof searchDetailed === "function") {
        try {
          const detailed = await (searchDetailed as (o: { query: string; placeId?: string; limit?: number }) => Promise<Record<string, unknown>>).call(corpus, opts);
          const hits = Array.isArray(detailed.hits) ? detailed.hits : [];
          return textResult({
            ok: true, query: a.query, mode: "substring",
            hits, count: hits.length,
            totalHits: typeof detailed.totalHits === "number" ? detailed.totalHits : hits.length,
            truncated: detailed.truncated === true,
            limitRequested: detailed.limitRequested ?? null,
            effectiveLimit: detailed.effectiveLimit ?? null,
            limitClamped: detailed.limitClamped === true,
            scannedBytes: detailed.scannedBytes ?? null,
            scanTruncated: detailed.scanTruncated === true,
          });
        } catch (e) {
          const code = (e as { code?: unknown } | null)?.code;
          if (code === "invalid_arg") {
            return textResult({ ok: false, error: `scripts_search_corpus: ${e instanceof Error ? e.message : String(e)}`, code: "invalid_argument", query: a.query, mode: "substring" }, true);
          }
          if (code === "no_corpus") {
            return textResult({ ok: false, error: `scripts_search_corpus: ${e instanceof Error ? e.message : String(e)}`, code: "no_corpus", query: a.query, mode: "substring", ...(opts.placeId !== undefined ? { placeId: opts.placeId } : {}) }, true);
          }
          return codedErrorResult(e);
        }
      }
      const hits = await corpus.search(opts);
      return textResult({ ok: true, query: a.query, hits, count: hits.length });
    } catch (e) { return codedErrorResult(e); }
  });

  regTool("reference_graph", {
    description: "Build a reference graph over harvested corpus script sources (remote call sites + require edges, optionally joined with learned remote schemas) and answer summary/remote/script/requires queries server-side. action:function{name} builds the name-based call graph (buildCallGraph) and returns queryFunction {defs,callers}; action:callers{name} returns callersOf(name). With no corpus sources, returns typed ok:false code no_corpus (run scripts_harvest first).",
    inputSchema: {
      action: z.enum(["summary", "remote", "script", "requires", "function", "callers"]),
      name: str, path: str, target: str,
      placeId: z.union([z.string(), z.number()]).optional(),
      limit: num,
    },
  }, async (a: Args) => {
    const action = typeof a.action === "string" ? a.action : "";
    const placeId = typeof a.placeId === "string" && a.placeId.length > 0 ? a.placeId : typeof a.placeId === "number" ? String(a.placeId) : undefined;
    const limit = typeof a.limit === "number" && Number.isFinite(a.limit) && a.limit > 0 ? Math.floor(a.limit) : undefined;
    try {
      const scripts = await loadCorpusScripts(placeId, limit !== undefined ? Math.max(limit, 500) : undefined);
      if (scripts.length === 0) {
        return textResult({ ok: false, code: "no_corpus", error: "reference_graph: no script sources in the corpus - run scripts_harvest first to populate the corpus", action: action || null, ...(placeId ? { placeId } : {}) }, true);
      }
      const caveats: string[] = [];
      if (action === "function" || action === "callers") {
        const name = typeof a.name === "string" ? a.name : typeof a.target === "string" ? a.target : "";
        if (!name) return textResult({ ok: false, error: `reference_graph ${action}: missing name (function name expected)`, code: "invalid_argument", action }, true);
        const cg = buildCallGraph({ scripts });
        const cgSummary = cg.summary();
        if (action === "function") {
          const q = cg.queryFunction(name);
          const callers = limit !== undefined ? (q?.callers ?? []).slice(0, limit) : (q?.callers ?? []);
          return textResult({ ok: true, action, name, defs: q?.defs ?? [], callers, count: callers.length, summary: cgSummary, caveats, ...(placeId ? { placeId } : {}) });
        }
        const allCallers = cg.callersOf(name);
        const callers = limit !== undefined ? allCallers.slice(0, limit) : allCallers;
        return textResult({ ok: true, action, name, callers, count: callers.length, summary: cgSummary, caveats, ...(placeId ? { placeId } : {}) });
      }
      let schemas: RemoteSchemaLike[] | undefined;
      try {
        const learner = new RemoteSchemaLearner({ store: shadowStore as never });
        const learned = learner.learn();
        schemas = (learned as unknown as Array<Record<string, unknown>>).map((s) => {
          const args = Array.isArray(s.args) ? [...s.args].sort((x: unknown, y: unknown) => ((x as { index?: number }).index ?? 0) - ((y as { index?: number }).index ?? 0)) : [];
          return {
            remotePath: typeof s.remotePath === "string" ? s.remotePath : undefined,
            name: typeof s.remotePath === "string" ? (s.remotePath.split(".").pop() ?? undefined) : undefined,
            argTypes: args.map((entry) => {
              const types = (entry as { types?: Record<string, unknown> }).types;
              return types && typeof types === "object" ? Object.keys(types).join("|") : "unknown";
            }),
          } as RemoteSchemaLike;
        });
        if (schemas.length === 0) caveats.push("remote schema join: no learned remote schemas in the shadow store; call sites carry no schemaArgTypes");
      } catch {
        schemas = undefined;
        caveats.push("remote schema join unavailable (shadow store learner failed); graph built without schema join");
      }
      const graph = buildReferenceGraph({ scripts, ...(schemas !== undefined ? { schemas } : {}) });
      const appliedLimit = (arr: unknown[]): unknown[] => limit !== undefined ? arr.slice(0, limit) : arr;
      const graphSummary = graph.summary() as unknown as Record<string, unknown>;
      if (Array.isArray(graphSummary.truncatedRemotes) && graphSummary.truncatedRemotes.length > 0) {
        caveats.push(`reference_graph: caller lists for ${graphSummary.truncatedRemotes.length} remote(s) were cut at the per-remote cap (${(graphSummary.truncatedRemotes as unknown[]).slice(0, 10).join(", ")})`);
      }
      if (typeof graphSummary.localCalleeCalls === "number" && graphSummary.localCalleeCalls > 0) {
        caveats.push(`reference_graph: ${graphSummary.localCalleeCalls} local-variable callee call site(s) excluded from remote rankings (low confidence; names: ${((graphSummary.excludedLocalCallees as unknown[]) ?? []).slice(0, 10).join(", ")})`);
      }
      if (action === "summary") {
        const summary = graph.summary();
        const topRemotes = typeof graph.topRemotes === "function"
          ? graph.topRemotes(10)
          : [...graph.byRemote.entries()]
            .map(([name, calls]) => ({ name, calls: calls.length }))
            .sort((x, y) => y.calls - x.calls || x.name.localeCompare(y.name))
            .slice(0, 10);
        return textResult({
          ok: true, action, summary, topRemotes, caveats,
          localCalleeCalls: typeof graphSummary.localCalleeCalls === "number" ? graphSummary.localCalleeCalls : 0,
          excludedLocalCallees: Array.isArray(graphSummary.excludedLocalCallees) ? graphSummary.excludedLocalCallees : [],
          ...(placeId ? { placeId } : {}),
        });
      }
      if (action === "remote") {
        const name = typeof a.name === "string" ? a.name : typeof a.target === "string" ? a.target : "";
        if (!name) return textResult({ ok: false, error: "reference_graph remote: missing name (remote name expected)", code: "invalid_argument", action }, true);
        const allCalls = queryRemote(graph, name) as unknown[];
        const calls = appliedLimit(allCalls);
        if (allCalls.length === 0) {
 // a 0-call remote is never silently indistinguishable from an
          // unknown one; missCaveat states the corpus is partial (absence is not
          // proof) and flags names that only appeared as local-variable callees.
          const miss = typeof graph.missCaveat === "function" ? graph.missCaveat(name) : null;
          caveats.push(miss ?? `no call sites for remote "${name}" in the harvested corpus; the corpus is partial so absence is not proof the remote does not exist`);
        }
        return textResult({ ok: true, action, name, calls, count: calls.length, caveats, ...(placeId ? { placeId } : {}) });
      }
      if (action === "script") {
        const p = typeof a.path === "string" ? a.path : typeof a.target === "string" ? a.target : "";
        if (!p) return textResult({ ok: false, error: "reference_graph script: missing path (script path expected)", code: "invalid_argument", action }, true);
        const entry = queryScript(graph, p);
        return textResult({ ok: true, action, path: p, calls: appliedLimit(entry.calls as unknown[]), requires: appliedLimit(entry.requires as unknown[]), caveats, ...(placeId ? { placeId } : {}) });
      }
      if (action === "requires") {
        const target = typeof a.target === "string" ? a.target : typeof a.name === "string" ? a.name : undefined;
        const allEdges = queryRequires(graph, target) as unknown[];
        // MB-36/wish-15: cap require edges so a dense corpus cannot dump 50KB+.
        const REQUIRES_CAP = 500;
        const cap = limit !== undefined ? Math.min(limit, REQUIRES_CAP) : REQUIRES_CAP;
        const edges = allEdges.slice(0, cap);
        if (allEdges.length > edges.length) {
          caveats.push(`reference_graph requires: ${allEdges.length - edges.length} edge(s) omitted (cap ${cap}; pass limit up to ${REQUIRES_CAP} for more)`);
        }
        return textResult({ ok: true, action, ...(target ? { target } : {}), requires: edges, count: edges.length, totalRequires: allEdges.length, requiresTruncated: allEdges.length > edges.length, caveats, ...(placeId ? { placeId } : {}) });
      }
      return textResult({ ok: false, error: `reference_graph: unknown action "${action}" (expected summary|remote|script|requires|function|callers)`, code: "invalid_argument", action: action || null }, true);
    } catch (e) { return codedErrorResult(e); }
  });

  regTool("dead_remotes", {
    description: "Server-side dead-remote finder for a place: profile-inventoried remotes (GameProfileStore inventories) that no harvested corpus script references (reference-graph remote names, best-effort) and that shadow traffic has not shown (RemoteShadowStore, when reachable; otherwise omitted with a caveat). Returns findDeadRemotes {dead:[{name,reasons}], summary:{total,dead,referenced,seenInTraffic,trafficChecked}}.",
    inputSchema: { placeId: z.union([z.string(), z.number()]) },
  }, async (a: Args) => {
    const placeIdRaw = a.placeId ?? a.place_id;
    if (!((typeof placeIdRaw === "string" && placeIdRaw.length > 0) || typeof placeIdRaw === "number")) {
      return textResult({ ok: false, error: "dead_remotes: missing placeId (string or number expected)", code: "invalid_argument" }, true);
    }
    const placeId = String(placeIdRaw);
    const caveats: string[] = [];
    let profileRemotes: string[] = [];
    let profileFound = false;
    try {
      const profile = await profileStore.get(placeId);
      const prec = (profile !== null && typeof profile === "object" && !Array.isArray(profile)) ? profile as Record<string, unknown> : null;
      if (!prec) {
        caveats.push(`no stored profile for place ${placeId} (run scripts_harvest first)`);
      } else {
        profileFound = true;
        const inv = (prec.inventories !== null && typeof prec.inventories === "object" && !Array.isArray(prec.inventories)) ? prec.inventories as Record<string, unknown> : null;
        const disc = (prec.discovery !== null && typeof prec.discovery === "object" && !Array.isArray(prec.discovery)) ? prec.discovery as Record<string, unknown> : null;
        const pickArr = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
        profileRemotes = [...pickArr(inv?.remotes), ...pickArr(prec.remotes), ...pickArr(disc?.remotes)];
      }
    } catch (e) {
      caveats.push(`profile: ${e instanceof Error ? e.message : String(e)}`);
    }
    let referencedNames: string[] = [];
    let corpusFound = false;
    try {
      const scripts = await loadCorpusScripts(placeId);
      if (scripts.length > 0) {
        corpusFound = true;
        const graph = buildReferenceGraph({ scripts });
        referencedNames = [...graph.byRemote.keys()];
      } else {
        caveats.push("no corpus sources for place; referencedNames empty (reference graph unavailable)");
      }
    } catch (e) {
      caveats.push(`reference graph: ${e instanceof Error ? e.message : String(e)}`);
    }
    let shadowSeenNames: string[] | undefined;
    try {
      if (typeof shadowStore.query === "function") {
        const events = shadowStore.query({});
        if (Array.isArray(events)) {
          shadowSeenNames = [];
          for (const ev of events as Array<Record<string, unknown>>) {
            const raw = (ev !== null && typeof ev === "object") ? (typeof ev.remotePath === "string" ? ev.remotePath : typeof ev.remote === "string" ? ev.remote : typeof ev.name === "string" ? ev.name : "") : "";
            // findDeadRemotes matches shadow names verbatim (case-insensitive
            // fallback only), so normalize full paths to their last segment.
            const lastSeg = raw.split(/[./\\]/).filter((seg) => seg.trim().length > 0).pop() ?? "";
            if (lastSeg.length > 0) shadowSeenNames.push(lastSeg.trim());
          }
        } else {
          caveats.push("shadow seen names unavailable (shadow store query returned no events array); traffic not checked");
        }
      } else {
        caveats.push("shadow seen names unavailable (shadow store not reachable); traffic not checked");
      }
    } catch (e) {
      caveats.push(`shadow seen names unavailable (${e instanceof Error ? e.message : String(e)}); traffic not checked`);
      shadowSeenNames = undefined;
    }
    if (!profileFound) {
      return textResult({
        ok: false, code: "not_found",
        error: `dead_remotes: no stored profile for place ${placeId} - run scripts_harvest/profile ingest first (dead-remote inference needs an inventoried remote list)`,
        placeId, dead: [],
        summary: { total: 0, dead: 0, referenced: 0, seenInTraffic: 0, trafficChecked: false },
        caveats,
      }, true);
    }
    if (profileRemotes.length > 0 && !corpusFound) {
      return textResult({
        ok: false, code: "no_corpus",
        error: `dead_remotes: no corpus sources for place ${placeId} - run scripts_harvest first (dead-remote inference needs harvested scripts to prove a remote is unreferenced)`,
        placeId, dead: [],
        summary: { total: profileRemotes.length, dead: 0, referenced: 0, seenInTraffic: 0, trafficChecked: false },
        caveats,
      }, true);
    }
    const result = findDeadRemotes({
      profileRemotes,
      referencedNames,
      ...(shadowSeenNames !== undefined ? { shadowSeenNames } : {}),
    });
    return textResult({ ok: true, placeId, dead: result.dead, summary: result.summary, caveats });
  });

  regTool("game_brief", {
    description: "Orientation brief for a place (server-side): buildBrief over the stored GameProfile (counts + history trend), capability coverage summary, and corpus reference-graph top remotes/entry points when available. MB-20: a supplied valid placeId resolves the real place title via the robloxWeb placeInfo path (placeLookup/placeTitleSource echoed); lookup failure degrades to code place_lookup_failed with the stored profile name and a caveat, never a fabricated 'Place <id>' title. Missing pieces degrade to caveats, never fabricated.",
    inputSchema: { placeId: z.union([z.string(), z.number()]).optional() },
  }, async (a: Args) => {
 // a non-numeric or <=0 placeId must fail typed instead of
    // fabricating a zeroed brief titled "Place not-a-number".
    const suppliedPlaceId = a.placeId !== undefined;
    if (a.placeId !== undefined) {
      const raw = typeof a.placeId === "number" ? a.placeId
        : typeof a.placeId === "string" && /^\d+$/.test(a.placeId.trim()) ? Number(a.placeId.trim()) : NaN;
      if (!Number.isSafeInteger(raw) || raw <= 0) {
        return textResult({ ok: false, error: `game_brief: placeId must be a positive integer (got ${JSON.stringify(a.placeId)})`, code: "invalid_argument", placeId: a.placeId }, true);
      }
    }
    const caveats: string[] = [];
    let placeId: string | undefined = typeof a.placeId === "string" && a.placeId.length > 0 ? a.placeId.trim() : typeof a.placeId === "number" ? String(a.placeId) : undefined;
    let profile: unknown = null;
    try {
      if (placeId === undefined && typeof profileStore.list === "function") {
        try {
          const listed = await profileStore.list();
          const first = Array.isArray(listed) ? listed[0] as Record<string, unknown> | undefined : undefined;
          if (first && typeof first.placeId === "string") {
            placeId = first.placeId;
            caveats.push("placeId not supplied; using first stored profile");
          }
        } catch { /* fall through with no placeId */ }
      }
      if (placeId !== undefined && typeof profileStore.get === "function") {
        try { profile = await profileStore.get(placeId); } catch (e) { caveats.push(`profile: ${e instanceof Error ? e.message : String(e)}`); }
        if (profile === null || profile === undefined) caveats.push(`no stored profile for place ${placeId} (run scripts_harvest first)`);
      } else if (placeId === undefined) {
        caveats.push("placeId not supplied and no stored profile could be selected");
      }
      const counts = compactProfile(profile).counts;
      const profileRec = (profile !== null && typeof profile === "object" && !Array.isArray(profile)) ? profile as Record<string, unknown> : null;
      const meta = profileRec && profileRec.meta !== null && typeof profileRec.meta === "object" ? profileRec.meta as Record<string, unknown> : null;
      const storedName = (typeof profileRec?.name === "string" ? profileRec.name.trim() : "")
        || (typeof meta?.placeName === "string" ? meta.placeName.trim() : "")
        || (typeof meta?.name === "string" ? meta.name.trim() : "")
        || undefined;
 // resolve the real place title via the existing robloxWeb
      // place-info path when a valid placeId was supplied. Lookup failure is a
      // typed fallback (place_lookup_failed) using the stored profile name -
      // never a fabricated "Place <id>" title.
      let resolvedName: string | undefined;
      let placeLookup: Record<string, unknown> | undefined;
      if (suppliedPlaceId && placeId !== undefined) {
        const pidNum = Number(placeId);
        try {
          const info = await webPlaceInfo(pidNum);
          const infoRec = info !== null && typeof info === "object" && !Array.isArray(info) ? info as Record<string, unknown> : null;
          const resolved = infoRec && typeof infoRec.name === "string" ? infoRec.name.replace(/[\r\n]+/g, " ").trim() : "";
          if (resolved.length > 0) {
            resolvedName = resolved;
            placeLookup = { ok: true, placeId: pidNum, name: resolved };
          } else {
            placeLookup = { ok: false, code: "place_lookup_failed", placeId: pidNum, error: "place info response carried no usable name" };
          }
        } catch (e) {
          placeLookup = { ok: false, code: "place_lookup_failed", placeId: pidNum, error: e instanceof Error ? e.message : String(e) };
        }
        if (placeLookup.ok === false) {
          const lookupError = String(placeLookup.error ?? "unknown error");
          if (storedName !== undefined) {
            caveats.push(`place title lookup failed (place_lookup_failed): ${lookupError}; using stored profile name "${storedName}" (not verified against Roblox)`);
          } else {
            caveats.push(`place title lookup failed (place_lookup_failed): ${lookupError}; no stored profile name - title left unresolved (not fabricated from the id)`);
          }
        }
      }
      const placeLookupFailed = placeLookup?.ok === false;
      const gameName = resolvedName
        ?? storedName
        ?? (placeLookupFailed ? "Unknown place" : undefined);
      const placeTitle = resolvedName ?? storedName ?? null;
      const placeTitleSource = resolvedName !== undefined ? "roblox_place_info"
        : storedName !== undefined ? "stored_profile"
        : "unresolved";
      // History trend from the profile store.
      let historyTrend: BriefInput["historyTrend"];
      if (placeId !== undefined && typeof profileStore.listHistory === "function") {
        try {
          const history = await profileStore.listHistory(placeId);
          if (Array.isArray(history)) {
            historyTrend = (history as Array<Record<string, unknown>>).map((h) => {
              const summary = (h.summary !== null && typeof h.summary === "object") ? h.summary as Record<string, unknown> : {};
              return {
                at: typeof h.at === "string" ? h.at : "",
                scripts: typeof summary.scripts === "number" ? summary.scripts : 0,
                remotes: typeof summary.remotes === "number" ? summary.remotes : 0,
              };
            }).filter((pt) => pt.at.length > 0);
          }
        } catch (e) { caveats.push(`history: ${e instanceof Error ? e.message : String(e)}`); }
      }
      // Coverage summary (same DI path as game_dump's coverage section).
      let coverageSummary: BriefInput["coverageSummary"];
      try {
        const effKey = resolveClientKey(bridgeLike, undefined);
        const caps = effKey ? bridgeCapabilitiesFor(bridgeLike, effKey, capabilitiesByClient) : null;
        const coverage = reportCoverage(caps ?? null) as unknown as Record<string, unknown>;
        const summary = (coverage.summary !== null && typeof coverage.summary === "object") ? coverage.summary as Record<string, unknown> : {};
        coverageSummary = {};
        for (const [k, v] of Object.entries(summary)) if (typeof v === "number") coverageSummary[k] = v;
        if (!caps) caveats.push("coverage: no capability scan for the effective client; research verdicts only");
      } catch (e) { caveats.push(`coverage: ${e instanceof Error ? e.message : String(e)}`); }
      // Graph-derived top remotes / entry points (best-effort corpus).
      let topRemotes: BriefInput["topRemotes"];
      let entryPoints: BriefInput["entryPoints"];
      try {
        const scripts = await loadCorpusScripts(placeId);
        if (scripts.length > 0) {
          const graph = buildReferenceGraph({ scripts });
          topRemotes = [...graph.byRemote.entries()]
            .map(([name, calls]) => ({ name, calls: calls.length }))
            .sort((x, y) => y.calls - x.calls || x.name.localeCompare(y.name))
            .slice(0, 10);
          const inbound = new Map<string, number>();
          for (const edges of queryRequires(graph)) inbound.set(edges.target, (inbound.get(edges.target) ?? 0) + 1);
          entryPoints = [...inbound.entries()]
            .map(([path, count]) => ({ path, inbound: count }))
            .sort((x, y) => y.inbound - x.inbound || x.path.localeCompare(y.path))
            .slice(0, 10);
        } else {
          caveats.push("reference graph unavailable: no corpus sources (run scripts_harvest first)");
        }
      } catch (e) { caveats.push(`reference graph: ${e instanceof Error ? e.message : String(e)}`); }
      const brief = buildBrief({
        ...(placeId ? { placeId } : {}),
        ...(gameName ? { gameName } : {}),
        counts,
        ...(topRemotes ? { topRemotes } : {}),
        ...(entryPoints ? { entryPoints } : {}),
        ...(coverageSummary ? { coverageSummary } : {}),
        ...(historyTrend && historyTrend.length > 0 ? { historyTrend } : {}),
      });
      const allCaveats = [...brief.caveats, ...caveats];
      return textResult({
        ok: true,
        ...(placeId ? { placeId } : {}),
        ...(placeLookupFailed ? { code: "place_lookup_failed" } : {}),
        ...(placeLookup ? { placeLookup, placeTitle, placeTitleSource } : {}),
        brief: { ...brief, caveats: allCaveats },
        headline: brief.headline,
        counts: brief.counts,
        topRemotes: brief.topRemotes,
        entryPoints: brief.entryPoints,
        historyTrend: brief.historyTrend,
        startHere: brief.startHere,
        caveats: allCaveats,
      });
    } catch (e) { return codedErrorResult(e); }
  });

  // Shared exportId correlation for saveinstance_retrieve and
  // saveinstance_bytecode_extract (A3 §4 B2.2 factoring — one locate path,
  // no copy-paste): record artifactPath wins when absolute, otherwise the
  // exact export is located by id under the candidate dirs.
  async function resolveSaveinstanceExportIdSource(
    exportIdArg: string,
    locateOpts: LocateOptions,
    toolName: string,
  ): Promise<
    | { ok: true; sourcePath: string; extensionHint?: string; found: unknown[]; searchedDirs: string[]; record: Record<string, unknown> | null }
    | { ok: false; result: ToolResult }
  > {
    const record = await readSaveinstanceExportRecord(exportIdArg);
    let extensionHint: string | undefined;
    const recordArtifactPath = record && typeof record.artifactPath === "string" && record.artifactPath.length > 0
      ? record.artifactPath : undefined;
    if (recordArtifactPath !== undefined) {
      const extMatch = recordArtifactPath.match(/(\.[a-z0-9]+)(?:\.partial)?$/i);
      if (extMatch) extensionHint = extMatch[1]!.toLowerCase();
    }
    if (recordArtifactPath !== undefined && isAbsolute(recordArtifactPath)) {
      return { ok: true, sourcePath: recordArtifactPath, extensionHint, found: [], searchedDirs: [], record };
    }
    const located = await locateSaveinstance({
      ...locateOpts,
      nameHint: exportIdArg,
      ...(typeof record?.startedAtMs === "number" && locateOpts.sinceMs === undefined
        ? { sinceMs: Math.max(0, Math.floor(record.startedAtMs) - 1000) } : {}),
    });
    const found = located.found ?? [];
    const searchedDirs = located.searchedDirs ?? [];
    const lowerId = exportIdArg.toLowerCase();
    const matches = (found as Array<{ path: string; size?: number }>).filter((f) =>
      typeof f?.path === "string" && f.path.toLowerCase().includes(lowerId));
    const normalisedHint = recordArtifactPath ? recordArtifactPath.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase() : undefined;
    const exact = normalisedHint !== undefined
      ? matches.filter((f) => f.path.replace(/\\/g, "/").toLowerCase().endsWith(normalisedHint) || f.path.replace(/\\/g, "/").toLowerCase().endsWith(normalisedHint.replace(/\.partial$/, "")))
      : [];
    const chosen = exact[0] ?? matches[0];
    if (!chosen) {
      return {
        ok: false,
        result: textResult({
          ok: false, code: "not_found",
          error: record
            ? `${toolName}: no artifact for exportId "${exportIdArg}" found in the searched directories`
            : `${toolName}: no export record and no artifact with id "${exportIdArg}" found`,
          exportId: exportIdArg, found, searchedDirs,
        }, true),
      };
    }
    return { ok: true, sourcePath: chosen.path, extensionHint, found, searchedDirs, record };
  }

  regTool("saveinstance_retrieve", {
    description: "Copy executor-FS saveinstance export→exports VFS (exports/[placeId/]<file>), source unmodified. By exportId (preferred; record+exact match; correlation:\"exportId\"), sourcePath (absolute; \"explicit-path\"), or legacy sinceMs/nameHint/candidateDirs/executorName newest-mtime (\"mtime-window\",confidence:\"low\"). Binary-safe copy (1MiB chunks). Returns {ok,storedPath,sourcePath,size,sha256(stored bytes),format binary|xml|unknown,complete,correlation,exportId?,confidence?,found?,searchedDirs?}. Complete iff binary END+</roblox> / XML closes </roblox>; .partial never; incomplete→io/incomplete_artifact unless allowPartial:true (complete:false). maxBytes def 268435456. compression \"none\"|\"lz4\" (def none): lz4 raw-blocks binary chunks (END/incompressible raw; pre-compressed passthrough) +compression:{mode,chunks,chunksCompressed,chunksStoredRaw,verifyFailures,bytesBefore,bytesAfter}; size/sha256 over stored bytes.",
    inputSchema: {
      exportId: str, sourcePath: str, allowPartial: z.boolean().optional(), maxBytes: num,
      compression: z.enum(["none", "lz4"]).optional(),
      sinceMs: num, nameHint: str, placeId: z.union([z.string(), z.number()]).optional(),
      storeAsProfile: z.union([z.boolean(), z.string()]).optional(), candidateDirs: z.unknown().optional(), executorName: str,
    },
  }, async (a: Args) => {
    try {
      const bad = (error: string) => textResult({ ok: false, code: "invalid_argument", error }, true);
      let exportIdArg: string | undefined;
      if (a.exportId !== undefined) {
        if (typeof a.exportId !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(a.exportId)) {
          return bad("saveinstance_retrieve: exportId must match ^[A-Za-z0-9_-]{1,80}$");
        }
        exportIdArg = a.exportId;
      }
      let sourcePathArg: string | undefined;
      if (a.sourcePath !== undefined) {
        if (typeof a.sourcePath !== "string" || a.sourcePath.trim().length === 0) {
          return bad("saveinstance_retrieve: sourcePath must be a non-empty string");
        }
        const sp = a.sourcePath.trim();
        sourcePathArg = isAbsolute(sp) ? sp : resolve(sp);
      }
      if (a.allowPartial !== undefined && typeof a.allowPartial !== "boolean") {
        return bad("saveinstance_retrieve: allowPartial must be a boolean");
      }
      const allowPartial = a.allowPartial === true;
      if (a.compression !== undefined && a.compression !== "none" && a.compression !== "lz4") {
        return bad('saveinstance_retrieve: compression must be "none" or "lz4"');
      }
      const compression = a.compression === "lz4" ? "lz4" as const : "none" as const;
      let maxBytes: number | undefined;
      if (a.maxBytes !== undefined) {
        if (typeof a.maxBytes !== "number" || !Number.isFinite(a.maxBytes) || a.maxBytes < 1) {
          return bad("saveinstance_retrieve: maxBytes must be a positive finite number");
        }
        maxBytes = Math.min(1073741824, Math.floor(a.maxBytes));
      }
      const locateOpts: LocateOptions = {};
      if (typeof a.sinceMs === "number") locateOpts.sinceMs = a.sinceMs;
      if (typeof a.nameHint === "string") locateOpts.nameHint = a.nameHint;
      if (typeof a.executorName === "string") locateOpts.executorName = a.executorName;
      if (Array.isArray(a.candidateDirs)) locateOpts.candidateDirs = a.candidateDirs.filter((d): d is string => typeof d === "string");
      const placeId = typeof a.placeId === "string" && /^[A-Za-z0-9_-]+$/.test(a.placeId)
        ? a.placeId
        : typeof a.placeId === "number" ? String(a.placeId) : undefined;
      const asProfile = a.storeAsProfile === true || (typeof a.storeAsProfile === "string" && a.storeAsProfile.length > 0);

      let sourcePath: string;
      let extensionHint: string | undefined;
      let correlation: "exportId" | "explicit-path" | "mtime-window";
      let found: unknown[] | undefined;
      let searchedDirs: string[] | undefined;
      let record: Record<string, unknown> | null = null;
      if (exportIdArg !== undefined) {
        correlation = "exportId";
        const resolved = await resolveSaveinstanceExportIdSource(exportIdArg, locateOpts, "saveinstance_retrieve");
        if (!resolved.ok) return resolved.result;
        sourcePath = resolved.sourcePath;
        extensionHint = resolved.extensionHint;
        found = resolved.found;
        searchedDirs = resolved.searchedDirs;
        record = resolved.record;
      } else if (sourcePathArg !== undefined) {
        correlation = "explicit-path";
        sourcePath = sourcePathArg;
      } else {
        correlation = "mtime-window";
        const located = await locateSaveinstance(locateOpts);
        found = located.found ?? [];
        searchedDirs = located.searchedDirs ?? [];
        if (found.length === 0) {
          return textResult({
            ok: false, code: "not_found", error: "no saveinstance export found",
            found: [], searchedDirs: searchedDirs ?? [],
          }, true);
        }
        sourcePath = (found[0] as { path: string }).path;
      }
      const retrieved = await retrieveSaveinstance(
        { path: sourcePath },
        {
          vfsDest: exportsVfs,
          destDir: "exports",
          allowPartial,
          compression,
          correlation,
          ...(exportIdArg !== undefined ? { exportId: exportIdArg } : {}),
          ...(extensionHint !== undefined ? { extensionHint } : {}),
          ...(maxBytes !== undefined ? { maxBytes } : {}),
          ...(placeId !== undefined && (asProfile || a.placeId !== undefined) ? { placeId } : {}),
          // No allowedDirs re-check: locate guarantees realpath containment; explicit
          // paths and absolute record paths are host-local and caller-supplied.
        },
      );
      // User fix: one-line server log (stderr pattern as in src/server.ts /
      // dynDbg above — never stdout, which is the MCP stdio protocol). The
      // wrapper's recordAudit entry for this tool call also fires.
      console.error(`[saveinstance] saved: ${retrieved.artifactPath} (${retrieved.size} bytes, sha256 ${retrieved.sha256.slice(0, 12)})`);
      return textResult({
        ok: true,
        storedPath: retrieved.storedPath,
        artifactPath: retrieved.artifactPath,
        sourcePath: retrieved.sourcePath ?? sourcePath,
        size: retrieved.size,
        sha256: retrieved.sha256,
        format: retrieved.format,
        complete: retrieved.complete,
        compression: retrieved.compression,
        correlation: retrieved.correlation,
        ...(retrieved.exportId !== undefined ? { exportId: retrieved.exportId } : {}),
        ...(correlation === "mtime-window" ? { confidence: "low" } : {}),
        ...(found !== undefined ? { found } : {}),
        ...(searchedDirs !== undefined ? { searchedDirs } : {}),
        ...(record !== null ? { record: { exportId: record.exportId, engine: record.engine, format: record.format, artifactPath: record.artifactPath } } : {}),
      });
    } catch (e) {
      if (isSaveinstanceRetrieveError(e)) {
        return textResult({
          ok: false, code: e.code,
          ...(e.reason !== undefined ? { reason: e.reason } : {}),
          error: e.message,
          ...(e.details ?? {}),
        }, true);
      }
      return codedErrorResult(e);
    }
  });

  // ---------------------------------------------------------------------------
  // saveinstance_bytecode_extract — A3 §3.3 (host-only, server-side: works
  // offline on a retrieved file with no client connected; sidecar writes
  // make it tier "mutating" via MUTATING_TOOLS). Parses embedded
  // roblox-mcp-bc-b64/v1 bytecode out of a binary .rbxl/.rbxm artifact,
  // verifies length+md5 per entry (corrupt entries counted, never emitted,
  // never fatal), and writes one verified .luac sidecar per unique hash.
  // ---------------------------------------------------------------------------
  const SI_EXTRACT_ARG_KEYS = new Set([
    "exportId", "sourcePath", "storedPath", "pathFilter", "bytecodeHash",
    "maxBytes", "maxExtractions", "allowPartial", "writeSidecars", "returnBytes",
  ]);
  regTool("saveinstance_bytecode_extract", {
    description: "Host-only embedded-bytecode extraction from a saveinstance binary (no client/executor; always listed). Exactly one of exportId (as saveinstance_retrieve), sourcePath (absolute), storedPath (exports-VFS path). Optional: pathFilter (substring), bytecodeHash (\"b:<hex>\"), maxBytes (def 268435456, hard 1073741824), maxExtractions (def 100000 verified uniques), allowPartial (def false; incomplete→io/incomplete_artifact), writeSidecars (def true; one .luac per unique verified hash→exports/bytecode/<stem>/; artifact unmodified), returnBytes none|inline (def none; inline only ≤8MiB verified else too_large). Parses uncompressed+LZ4; ZSTD→unsupportedZstdChunks, skipped. Unknown keys→invalid_argument. Returns {ok,correlation,sourcePath,storedPath?,exportId?,size,sha256(source bytes),complete,summary{sourcesScanned,placeholdersSeen,plainPlaceholders,embeddedFound,extracted,uniqueBytecode,duplicateInstances,unsupportedVersion,verifyFailed[],unsupportedZstdChunks,pathMismatch},entries[{path,className,instanceRef,reason,bytecodeHash,md5,bytecodeLen,byteLen,bytecodeSha256,sidecarPath?,bytecodeBase64?}] (first 1000, entriesTruncated),bytes?(inline only)}; corrupt→summary.verifyFailed, never emitted; XML→unsupported_format.",
    inputSchema: {
      exportId: str, sourcePath: str, storedPath: str, pathFilter: str, bytecodeHash: str,
      maxBytes: num, maxExtractions: num, allowPartial: z.boolean().optional(),
      writeSidecars: z.boolean().optional(), returnBytes: z.enum(["none", "inline"]).optional(),
    },
  }, async (a: Args) => {
    try {
      const bad = (error: string) => textResult({ ok: false, code: "invalid_argument", error }, true);
      for (const key of Object.keys(a)) {
        if (!SI_EXTRACT_ARG_KEYS.has(key)) return bad(`saveinstance_bytecode_extract: unknown argument "${key}" (allowed: ${[...SI_EXTRACT_ARG_KEYS].join(", ")})`);
      }
      const provided = (["exportId", "sourcePath", "storedPath"] as const).filter((k) => a[k] !== undefined);
      if (provided.length !== 1) {
        return bad("saveinstance_bytecode_extract: exactly one of exportId, sourcePath, storedPath must be given");
      }
      let exportIdArg: string | undefined;
      if (a.exportId !== undefined) {
        if (typeof a.exportId !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(a.exportId)) {
          return bad("saveinstance_bytecode_extract: exportId must match ^[A-Za-z0-9_-]{1,80}$");
        }
        exportIdArg = a.exportId;
      }
      let sourcePathArg: string | undefined;
      if (a.sourcePath !== undefined) {
        if (typeof a.sourcePath !== "string" || a.sourcePath.trim().length === 0) {
          return bad("saveinstance_bytecode_extract: sourcePath must be a non-empty string");
        }
        const sp = a.sourcePath.trim();
        sourcePathArg = isAbsolute(sp) ? sp : resolve(sp);
      }
      let storedPathArg: string | undefined;
      if (a.storedPath !== undefined) {
        if (typeof a.storedPath !== "string" || a.storedPath.trim().length === 0) {
          return bad("saveinstance_bytecode_extract: storedPath must be a non-empty string");
        }
        storedPathArg = a.storedPath.trim().replace(/\\/g, "/");
        if (isAbsolute(storedPathArg) || /^[A-Za-z]:/.test(storedPathArg) || storedPathArg.split("/").includes("..")) {
          return bad("saveinstance_bytecode_extract: storedPath must be a VFS-relative path without \"..\" segments");
        }
      }
      let pathFilter: string | undefined;
      if (a.pathFilter !== undefined) {
        if (typeof a.pathFilter !== "string") return bad("saveinstance_bytecode_extract: pathFilter must be a string");
        pathFilter = a.pathFilter;
      }
      let bytecodeHash: string | undefined;
      if (a.bytecodeHash !== undefined) {
        if (typeof a.bytecodeHash !== "string" || !/^b:[0-9a-fA-F]{32}$/.test(a.bytecodeHash)) {
          return bad('saveinstance_bytecode_extract: bytecodeHash must be exact "b:<md5-hex>"');
        }
        bytecodeHash = a.bytecodeHash;
      }
      let maxBytes: number | undefined;
      if (a.maxBytes !== undefined) {
        if (typeof a.maxBytes !== "number" || !Number.isFinite(a.maxBytes) || a.maxBytes < 1) {
          return bad("saveinstance_bytecode_extract: maxBytes must be a positive finite number");
        }
        maxBytes = Math.min(1073741824, Math.floor(a.maxBytes));
      }
      let maxExtractions: number | undefined;
      if (a.maxExtractions !== undefined) {
        if (typeof a.maxExtractions !== "number" || !Number.isFinite(a.maxExtractions) || a.maxExtractions < 0) {
          return bad("saveinstance_bytecode_extract: maxExtractions must be a non-negative finite number");
        }
        maxExtractions = Math.floor(a.maxExtractions);
      }
      if (a.allowPartial !== undefined && typeof a.allowPartial !== "boolean") {
        return bad("saveinstance_bytecode_extract: allowPartial must be a boolean");
      }
      if (a.writeSidecars !== undefined && typeof a.writeSidecars !== "boolean") {
        return bad("saveinstance_bytecode_extract: writeSidecars must be a boolean");
      }
      if (a.returnBytes !== undefined && a.returnBytes !== "none" && a.returnBytes !== "inline") {
        return bad('saveinstance_bytecode_extract: returnBytes must be "none" or "inline"');
      }
      const writeSidecars = a.writeSidecars !== false;

      let correlation: "exportId" | "explicit-path" | "stored-path";
      let filePath: string;
      if (exportIdArg !== undefined) {
        correlation = "exportId";
        const resolved = await resolveSaveinstanceExportIdSource(exportIdArg, {}, "saveinstance_bytecode_extract");
        if (!resolved.ok) return resolved.result;
        filePath = resolved.sourcePath;
      } else if (sourcePathArg !== undefined) {
        correlation = "explicit-path";
        filePath = sourcePathArg;
      } else {
        correlation = "stored-path";
        const vfsRoot = ((exportsVfs as unknown as { rootDir?: string }).rootDir)
          ?? deps.exportsStoreDir ?? anchoredStateDir();
        filePath = join(vfsRoot, ...(storedPathArg as string).split("/"));
      }

      const extracted = await extractSaveinstanceBytecode({
        filePath,
        ...(pathFilter !== undefined ? { pathFilter } : {}),
        ...(bytecodeHash !== undefined ? { bytecodeHash } : {}),
        ...(maxBytes !== undefined ? { maxBytes } : {}),
        ...(maxExtractions !== undefined ? { maxExtractions } : {}),
        allowPartial: a.allowPartial === true,
        writeSidecars,
        ...(writeSidecars ? {
          writeSidecar: async (sidecarPath: string, bytes: Buffer) => {
            if (typeof exportsVfs.writeBuffer === "function") {
              await exportsVfs.writeBuffer(sidecarPath, bytes);
            } else if (typeof exportsVfs.writefile === "function") {
              await exportsVfs.writefile(sidecarPath, bytes.toString("latin1"));
            } else {
              throw new Error("exports VFS has no write surface for bytecode sidecars");
            }
          },
        } : {}),
        returnBytes: a.returnBytes === "inline" ? "inline" : "none",
      });
      return textResult({
        ok: true,
        correlation,
        sourcePath: extracted.sourcePath,
        ...(correlation === "stored-path" ? { storedPath: storedPathArg } : {}),
        ...(exportIdArg !== undefined ? { exportId: exportIdArg } : {}),
        size: extracted.size,
        sha256: extracted.sha256,
        complete: extracted.complete,
        summary: extracted.summary,
        entries: extracted.entries,
        ...(extracted.entriesTruncated ? { entriesTruncated: true } : {}),
        ...(extracted.bytes !== undefined ? { bytes: extracted.bytes } : {}),
      });
    } catch (e) {
      if (isSaveinstanceRetrieveError(e)) {
        return textResult({
          ok: false,
          code: e.reason === "unsupported_format" ? "unsupported_format" : e.code,
          ...(e.reason !== undefined ? { reason: e.reason } : {}),
          error: e.message,
          ...(e.details ?? {}),
        }, true);
      }
      return codedErrorResult(e);
    }
  });

  // ---------------------------------------------------------------------------
  // Round2 wiring: remote_schema (server-side learning over the shadow
  // store), game_dump (composite bundle), autoexec_install (win32 host,
  // confirmed gate), screenshot_diff + profile_prune (server-side), and the
  // gated loader jobs (fpscap / thread identity / actors / metatable /
  // hidden props / signal extras / teleport queue / provenance / pill).
  // ---------------------------------------------------------------------------

  regTool("remote_schema", {
    description: "Server-side per-remote arg schemas from RemoteShadowStore: type distribution per arg index, optionality, ≤3 smallest samples, confidence low/medium/high (≥3/≥10 samples). Filters: remotePath, clientKey. remotePath canonical-dot normalized (game.Workspace.X, game://Workspace/X, missing-game all match); unknown→remote_path_not_found+known paths. Zero traffic→no_traffic; filtered-empty→ok:true schemas:[]+caveat. direction: in=received(FireClient/InvokeClient), out=sent(FireServer/InvokeServer).",
    inputSchema: { remotePath: str, client: str, direction: z.enum(["in", "out"]).optional() },
  }, async (a: Args) => {
    try {
      const remotePathRaw = typeof a.remotePath === "string" && a.remotePath.length > 0 ? a.remotePath : undefined;
      const normalizedPath = remotePathRaw !== undefined ? (normalizeRemotePath(remotePathRaw) ?? remotePathRaw) : undefined;
      const client = clientOf(a);
      const direction = a.direction === "in" || a.direction === "out" ? a.direction : undefined;
      const learner = new RemoteSchemaLearner({ store: shadowStore as never });
      const filter: Record<string, unknown> = {};
      if (client !== undefined) filter.clientKey = client;
      let events = shadowStore.query(filter) as unknown[];
      if (!Array.isArray(events)) events = [];
      const eventPathOf = (e: unknown): string | undefined => {
        if (e === null || typeof e !== "object") return undefined;
        const r = e as Record<string, unknown>;
        const raw = r.remotePath ?? r.path ?? r.instancePath ?? r.remote ?? r.name;
        return typeof raw === "string" && raw.length > 0 ? (normalizeRemotePath(raw) ?? raw) : undefined;
      };
      if (normalizedPath !== undefined) {
        events = events.filter((e) => eventPathOf(e) === normalizedPath);
      }
      if (direction !== undefined) {
        events = events.filter((e) => {
          if (e === null || typeof e !== "object") return false;
          const rec = e as Record<string, unknown>;
          return rec.direction === direction;
        });
      }
      if (normalizedPath === undefined && events.length === 0) {
        // Zero shadow traffic at all (no filter supplied) is a typed signal
        // consistent with remote_template/remote_shadow_query; traffic that
        // exists but is excluded by client/direction filters stays ok:true empty.
        let storeTotal = 0;
        try {
          const statsFn = (shadowStore as unknown as { stats?: unknown }).stats;
          if (typeof statsFn === "function") {
            const st = (statsFn as () => { total?: unknown }).call(shadowStore);
            if (st && typeof st.total === "number") storeTotal = st.total;
          }
          if (storeTotal === 0) {
            const allEvents = shadowStore.query({}) as unknown[];
            if (Array.isArray(allEvents)) storeTotal = Math.max(storeTotal, allEvents.length);
          }
        } catch { /* treat unknown store as no traffic */ }
        if (storeTotal === 0) {
          return textResult({
            ok: false, code: "no_traffic",
            error: "remote_schema: no shadow traffic in the RemoteShadowStore - start the remote shadow (remote_shadow_start), let traffic flow, then drain it via remote_shadow_events first",
            ...(client ? { client } : {}), ...(direction ? { direction } : {}),
          }, true);
        }
      }
      if (normalizedPath !== undefined && events.length === 0) {
        // List the paths actually present (after client/direction filtering) so
        // a format mismatch or typo is actionable.
        let allEvents = shadowStore.query(client !== undefined ? { clientKey: client } : {}) as unknown[];
        if (!Array.isArray(allEvents)) allEvents = [];
        const known = Array.from(new Set(allEvents.map(eventPathOf).filter((p): p is string => p !== undefined))).sort();
        return textResult({
          ok: false, code: "remote_path_not_found",
          error: `remote_schema: no shadow events for remotePath "${normalizedPath}"${remotePathRaw !== normalizedPath ? ` (normalized from "${remotePathRaw}")` : ""}${client ? ` for client ${client}` : ""}${direction ? ` direction=${direction}` : ""}; known remote paths (${known.length}): ${known.slice(0, 50).join(", ")}${known.length > 50 ? ", ..." : ""}`,
          remotePath: normalizedPath, ...(normalizedPath !== remotePathRaw ? { requestedRemotePath: remotePathRaw } : {}),
          knownRemotePaths: known.slice(0, 200), knownCount: known.length,
          ...(client ? { client } : {}), ...(direction ? { direction } : {}),
        }, true);
      }
      const schemas = learner.merge(events as never);
      const list = schemas as unknown as Array<Record<string, unknown>>;
      return textResult({
        ok: true, schemas: list, count: list.length,
        ...(normalizedPath ? { remotePath: normalizedPath } : {}),
        ...(normalizedPath !== undefined && normalizedPath !== remotePathRaw ? { requestedRemotePath: remotePathRaw } : {}),
        ...(client ? { client } : {}), ...(direction ? { direction } : {}),
        ...(list.length === 0 ? { caveat: events.length === 0 ? "no shadow events matched; schemas is empty" : "shadow events matched but no schemas were learned; schemas is empty" } : {}),
      });
    } catch (e) {
      return textResult({ ok: false, error: e instanceof Error ? e.message : String(e), code: "invalid_argument" }, true);
    }
  });

  regTool("game_dump", {
    description: "Composite game dump bundle: live client parts via loader jobs (game_info, class_histogram, services_inventory, remote_list) plus include-gated bounded harvest (script_list + capped decompiles), stored profile report, and coverage report, returned as one bundle {gameInfo?, histogram, services, remotes, harvest?, profileReport?, coverage, caveats[]}. Live parts that fail degrade to caveats (payload-only fields still return); placeId is taken from the arg or the game_info job.",
    inputSchema: {
      placeId: z.union([z.string(), z.number()]).optional(),
 // passthrough so unknown include keys reach the handler and fail
      // typed (invalid_argument naming allowed keys) instead of being stripped.
      include: z.object({
        harvest: z.boolean().optional(), profile: z.boolean().optional(),
        report: z.boolean().optional(), coverage: z.boolean().optional(),
      }).passthrough().optional(),
      timeoutMs: num, client: str,
      fields: z.array(z.string()).optional(), summaryOnly: z.boolean().optional(), maxChars: num,
    },
  }, async (a: Args) => {
    const timeoutMs = typeof a.timeoutMs === "number" ? a.timeoutMs : 30_000;
    const client = clientOf(a);
    // include defaults: harvest off unless true; profile/report/coverage on
    // unless false. Malformed shapes (non-object, unknown keys, non-boolean
    // values) fail typed before any live dispatch.
    if (a.include !== undefined) {
      if (a.include === null || typeof a.include !== "object" || Array.isArray(a.include)) {
        return errResult("game_dump: include must be an object {harvest?, profile?, report?, coverage?} of booleans", "invalid_argument");
      }
      const inc = a.include as Record<string, unknown>;
      const badKey = Object.keys(inc).find((k) => k !== "harvest" && k !== "profile" && k !== "report" && k !== "coverage");
      if (badKey !== undefined) return errResult(`game_dump: unknown include key "${badKey}" (allowed: harvest, profile, report, coverage)`, "invalid_argument");
      const badVal = Object.entries(inc).find(([, v]) => typeof v !== "boolean");
      if (badVal !== undefined) return errResult(`game_dump: include.${badVal[0]} must be a boolean`, "invalid_argument");
    }
    const include = (a.include !== null && typeof a.include === "object" && !Array.isArray(a.include))
      ? a.include as Record<string, unknown> : {};
    const wantHarvest = include.harvest === true;
    const wantProfile = include.profile !== false;
    const wantReport = include.report !== false;
    const wantCoverage = include.coverage !== false;
    const caveats: string[] = [];
    const bundle: Record<string, unknown> = { ok: true, caveats };

    const live = async (key: string, kind: string, payload: Args): Promise<unknown> => {
      try {
        const r = await submitTargeted(kind, payload, timeoutMs, client);
        if (!r.ok) { caveats.push(`${key}: ${kind} job failed: ${r.error ?? "job failed"}`); bundle[key] = null; return null; }
        bundle[key] = r.value ?? null;
        return r.value ?? null;
      } catch (e) {
        caveats.push(`${key}: ${kind} job failed: ${e instanceof Error ? e.message : String(e)}`);
        bundle[key] = null;
        return null;
      }
    };

    const gameInfo = await live("gameInfo", "game_info", {}) as Record<string, unknown> | null;
    let placeId: string | undefined;
    if (typeof a.placeId === "string" && a.placeId.length > 0) placeId = a.placeId;
    else if (typeof a.placeId === "number") placeId = String(a.placeId);
    else if (gameInfo && (typeof gameInfo.placeId === "string" || typeof gameInfo.placeId === "number")) placeId = String(gameInfo.placeId);
    if (placeId !== undefined) bundle.placeId = placeId;
    else caveats.push("placeId unknown (no placeId arg and game_info returned none); profile/harvest-ingest skipped");

    await live("histogram", "class_histogram", {});
    await live("services", "services_inventory", {});
    await live("remotes", "remote_list", {});

    if (wantHarvest) {
      const HARVEST_CAP = 10;
      try {
        const r = await submitTargeted("script_list", { limit: 100 }, timeoutMs, client);
        if (!r.ok) {
          caveats.push(`harvest: script_list job failed: ${r.error ?? "job failed"}`);
          bundle.harvest = { listed: 0, attempted: 0, ok: 0, failed: 0, scripts: [] };
        } else {
          let rawList: unknown[] = [];
          const v = r.value;
          if (Array.isArray(v)) rawList = v;
          else if (v !== null && typeof v === "object") {
            const vr = v as Record<string, unknown>;
            if (Array.isArray(vr.scripts)) rawList = vr.scripts;
            else if (Array.isArray(vr.items)) rawList = vr.items;
            else if (Array.isArray(vr.list)) rawList = vr.list;
          }
          const paths: string[] = [];
          for (const item of rawList) {
            if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
            const p = (item as Record<string, unknown>).path ?? (item as Record<string, unknown>).instancePath;
            if (typeof p === "string" && p.length > 0) paths.push(p);
          }
          const capped = paths.slice(0, HARVEST_CAP);
          if (paths.length > capped.length) caveats.push(`harvest: capped at ${HARVEST_CAP} of ${paths.length} listed scripts (bounded dump)`);
          const scripts: Array<Record<string, unknown>> = [];
          let okCount = 0;
          for (const path of capped) {
            try {
              const d = await submitTargeted("script_decompile", { target: path, path }, timeoutMs, client);
              if (!d.ok) { scripts.push({ path, ok: false, error: d.error ?? "decompile job failed" }); continue; }
              const dv = d.value;
              const src = typeof dv === "string" ? dv
                : (dv !== null && typeof dv === "object" && !Array.isArray(dv)
                  ? String((dv as Record<string, unknown>).source ?? (dv as Record<string, unknown>).text ?? "")
                  : "");
              if (!src) { scripts.push({ path, ok: false, error: "decompile job returned no source" }); continue; }
              okCount += 1;
              scripts.push({ path, ok: true, sourceBytes: Buffer.byteLength(src, "utf8") });
              if (placeId !== undefined && typeof profileStore.ingest === "function") {
                try { await profileStore.ingest(placeId, { sourceAnalysis: analyzeSource(src) }); }
                catch { caveats.push(`harvest: profile ingest failed for ${path}`); }
              }
            } catch (e) {
              scripts.push({ path, ok: false, error: e instanceof Error ? e.message : String(e) });
            }
          }
          bundle.harvest = { listed: paths.length, attempted: capped.length, ok: okCount, failed: capped.length - okCount, scripts };
        }
      } catch (e) {
        caveats.push(`harvest: ${e instanceof Error ? e.message : String(e)}`);
        bundle.harvest = { listed: 0, attempted: 0, ok: 0, failed: 0, scripts: [] };
      }
    }

    if (wantProfile || wantReport) {
      if (placeId === undefined) {
        caveats.push("profileReport skipped: placeId unknown");
      } else {
        try {
          const profile = await profileStore.get(placeId);
          if (profile === null || profile === undefined) {
            caveats.push(`profileReport: no stored profile for place ${placeId} (run scripts_harvest or game_dump with include.harvest first)`);
            bundle.profileReport = null;
          } else if (wantReport) {
            const report = renderReport(profile as Record<string, unknown>);
            bundle.profileReport = {
              placeId, markdown: report.markdown, rendered: report.markdown,
              truncated: report.truncated, sections: report.sections, errors: report.errors,
              profile: wantProfile ? profile : undefined,
            };
          } else {
            bundle.profileReport = { placeId, profile };
          }
        } catch (e) {
          caveats.push(`profileReport: ${e instanceof Error ? e.message : String(e)}`);
          bundle.profileReport = null;
        }
      }
    }

    if (wantCoverage) {
      try {
        const effKey = resolveClientKey(bridgeLike, client);
        const caps = effKey ? bridgeCapabilitiesFor(bridgeLike, effKey, capabilitiesByClient) : null;
        bundle.coverage = reportCoverage(caps ?? null);
        if (!caps) caveats.push("coverage: no capability scan for the effective client; research verdicts only");
      } catch (e) {
        caveats.push(`coverage: ${e instanceof Error ? e.message : String(e)}`);
        bundle.coverage = null;
      }
    }
    bundle.clientKey = resolveClientKey(bridgeLike, client);
    let out: Record<string, unknown> = bundle;
    // Tools-side projections: fields is a keep-list (ok is always retained so
    // the caller can still tell success from failure); summaryOnly collapses
    // bulk sections to counts; maxChars caps the serialized body and marks it.
    if (Array.isArray(a.fields) && a.fields.length > 0) {
      const keep = (a.fields as unknown[]).filter((f): f is string => typeof f === "string");
      const picked: Record<string, unknown> = { ok: out.ok };
      const dropped: string[] = [];
      for (const f of keep) {
        if (f in out) picked[f] = out[f];
        else dropped.push(f);
      }
 // unknown keep-list names are never silently dropped.
      if (dropped.length > 0) {
        const existing = Array.isArray(out.caveats) ? (out.caveats as unknown[]) : [];
        picked.caveats = [...existing, `unknown field(s) ignored: ${dropped.join(", ")}`];
      }
      out = picked;
    }
    if (a.summaryOnly === true) {
 // summaryOnly must actually bound the payload. Collapse every bulk
      // section (remotes, harvest, profile blob, histogram/services/coverage)
      // to counts/scalars and report what was collapsed in caveats.
      out = { ...out };
      const collapsed: string[] = [];
      for (const key of ["remotes", "harvest", "profileReport", "profile", "gameInfo", "histogram", "services", "coverage"]) {
        if (!(key in out) || out[key] === undefined) continue;
        const before = dumpBytesOf(out[key]);
        // remotes/harvest always collapse (deterministic summary shape: count);
        // large blob sections collapse only when they are actually bulky.
        if (before <= 400 && key !== "remotes" && key !== "harvest") continue;
        out[key] = dumpShrinkSection(key, out[key]);
        collapsed.push(`${key} ${before}->${dumpBytesOf(out[key])} chars`);
      }
      if (collapsed.length > 0) {
        out.caveats = [...(Array.isArray(out.caveats) ? out.caveats as unknown[] : []), `summaryOnly: collapsed bulk sections (${collapsed.join("; ")})`];
      }
    }
    if (typeof a.maxChars === "number" && Number.isFinite(a.maxChars) && a.maxChars > 0) {
      const limit = Math.max(1, Math.floor(a.maxChars));
      if (dumpBytesOf(out) > limit) {
        const notes: string[] = [];
        out = { ...out };
        const shrinkOrder = ["profileReport", "profile", "harvest", "remotes", "gameInfo", "histogram", "services", "coverage"];
        for (const key of shrinkOrder) {
          if (dumpBytesOf(out) <= limit) break;
          if (!(key in out) || out[key] === undefined) continue;
          const before = dumpBytesOf(out[key]);
          if (before <= 200) continue;
          out[key] = dumpShrinkSection(key, out[key]);
          notes.push(`${key} ${before}->${dumpBytesOf(out[key])}`);
        }
        const essential = new Set(["ok", "caveats", "placeId", "clientKey", "truncated", "trimmedSections"]);
        while (dumpBytesOf(out) > limit) {
          let largestKey: string | null = null;
          let largestBytes = 0;
          for (const [k, v] of Object.entries(out)) {
            if (essential.has(k)) continue;
            const b = dumpBytesOf(v);
            if (b > largestBytes) { largestBytes = b; largestKey = k; }
          }
          if (largestKey === null || largestBytes <= 60) break;
          out[largestKey] = { omitted: true, originalChars: largestBytes };
          notes.push(`${largestKey} omitted (${largestBytes} chars)`);
        }
        const baseCaveats = Array.isArray(out.caveats) ? out.caveats as unknown[] : [];
        out.caveats = [
          ...baseCaveats,
          `game_dump output capped at ${limit} chars: ${notes.join("; ") || "sections trimmed"}`,
          "hint: pass fields:[...] to keep only needed sections, or raise maxChars",
        ];
        out.truncated = true;
        if (a.summaryOnly !== true) out.trimmedSections = notes;
        if (dumpBytesOf(out) > limit) {
          out = {
            ok: true, truncated: true, summaryOnly: a.summaryOnly === true ? true : undefined,
            placeId: out.placeId, clientKey: out.clientKey,
            caveats: [
              ...baseCaveats,
              `game_dump output capped at ${limit} chars: ${notes.join("; ") || "sections trimmed"}`,
              "hint: raise maxChars or pass fields:[...] for specific sections",
            ],
            ...(a.summaryOnly !== true ? { trimmedSections: notes } : {}),
          };
        }
      }
    }
    return textResult(out);
  });

  regTool("autoexec_install", {
    description: "Install roblox/loader.lua into an executor autoexec folder on this win32 host. Requires confirmed:true (the loader then runs on every inject). Target dir: explicit absolute `dir`, else the ROBLOX_MCP_AUTOEXEC_DIRS env targets (optionally filtered by executor solara|frost); an existing different loader is backed up to <file>.bak-<ts> first. Loader source is read from <cwd>/roblox/loader.lua at call time.",
    inputSchema: { confirmed: z.boolean().optional(), confirm: z.boolean().optional(), executor: z.enum(["solara", "frost"]).optional(), dir: str },
  }, async (a: Args) => {
    const blocked = win32Blocked();
    if (blocked) return blocked;
    if (a.confirmed !== true) {
      return textResult({ ok: false, error: "autoexec_install requires confirmed:true (installing makes the loader run on every inject)", code: "confirmation_required" }, true);
    }
    try {
      const detect = deps.detectAutoexecTargets ?? ((o?: { platform?: string; env?: Record<string, string | undefined> }) => detectAutoexecTargets(o ?? {}));
      const install = deps.installAutoexec ?? installAutoexec;
      let dir = typeof a.dir === "string" && a.dir.length > 0 ? a.dir : undefined;
      let targets: AutoexecTarget[] = [];
      if (dir === undefined) {
        targets = detect({ platform });
        if (typeof a.executor === "string") targets = targets.filter((t) => t.executor === a.executor);
        if (targets.length === 0) {
          return textResult({ ok: false, error: "no autoexec target configured: set ROBLOX_MCP_AUTOEXEC_DIRS (e.g. solara:C:\\path\\to\\autoexec) or pass an absolute dir", code: "no_autoexec_target", targets: [] }, true);
        }
        if (targets.length > 1 && typeof a.executor !== "string") {
          return textResult({ ok: false, error: `multiple autoexec targets configured; pass executor (solara|frost) or dir to choose`, code: "ambiguous_autoexec_target", targets }, true);
        }
        dir = targets[0]!.dir;
      }
      let loaderSource: string;
      try {
        loaderSource = typeof deps.autoexecLoaderSource === "function"
          ? deps.autoexecLoaderSource()
          : deps.autoexecLoaderSource !== undefined
            ? deps.autoexecLoaderSource
            : readFileSync(resolve(process.cwd(), "roblox", "loader.lua"), "utf8");
      } catch (e) {
        return textResult({ ok: false, error: `autoexec_install: cannot read loader source from <cwd>/roblox/loader.lua: ${e instanceof Error ? e.message : String(e)}`, code: "invalid_loader_source" }, true);
      }
      const result = await install({ targetDir: dir, confirmed: true, loaderSource });
      return textResult({ ok: true, executor: typeof a.executor === "string" ? a.executor : targets[0]?.executor ?? null, dir, targets, ...result, backupPath: result.backupPath ?? null });
    } catch (e) {
      const code = (e as { code?: unknown } | null)?.code;
      return textResult({
        ok: false, error: e instanceof Error ? e.message : String(e),
        code: typeof code === "string" && code ? code : "autoexec_install_failed",
      }, true);
    }
  });

  regTool("screenshot_diff", {
    description: "Pixel-diff two base64 PNG screenshots server-side (8-bit PNG decode; threshold compares the largest per-channel delta). Returns sameSize/dimensions/changedPixels/pctChanged/meanAbsDelta/bbox; a dimension mismatch returns sameSize:false with zeroed comparison stats (not compared). Accepts beforeBase64/afterBase64 strings, or before/after as base64 strings or objects carrying {base64|dataBase64|value.base64} (e.g. the JSON text block that host_screenshot/screenshot appends as its second content item).",
    inputSchema: {
      beforeBase64: z.string().optional(), afterBase64: z.string().optional(),
      before: z.unknown().optional(), after: z.unknown().optional(),
      threshold: num,
    },
  }, async (a: Args) => {
    const b64Of = (direct: unknown, alt: unknown): string | null => {
      if (typeof direct === "string" && direct.length > 0) return direct;
      if (typeof alt === "string" && alt.length > 0) return alt;
      if (alt !== null && typeof alt === "object" && !Array.isArray(alt)) {
        const rec = alt as Record<string, unknown>;
        const val = (rec.value !== null && typeof rec.value === "object" && !Array.isArray(rec.value)) ? rec.value as Record<string, unknown> : null;
        const cand = rec.base64 ?? rec.dataBase64 ?? val?.base64 ?? val?.dataBase64;
        if (typeof cand === "string" && cand.length > 0) return cand;
      }
      return null;
    };
    const before = b64Of(a.beforeBase64, a.before);
    const after = b64Of(a.afterBase64, a.after);
    if (before === null || after === null) {
      return textResult({ ok: false, error: "screenshot_diff requires beforeBase64 and afterBase64 (strings), or before/after base64/objects", code: "invalid_argument" }, true);
    }
    try {
      const diff = diffPngBase64(before, after, typeof a.threshold === "number" ? { threshold: a.threshold } : {});
      return textResult({ ok: true, ...diff, diff });
    } catch (e) {
      const code = (e as { code?: unknown } | null)?.code;
      return textResult({ ok: false, error: e instanceof Error ? e.message : String(e), code: typeof code === "string" && code ? code : "invalid_argument" }, true);
    }
  });

  regTool("profile_prune", {
    description: "Prune stored game profiles by count and age (GameProfileStore.prune): keep at most maxProfiles (prune default 50) and drop profiles older than maxAgeMs (default 90 days; 0 disables age eviction). Server-side; returns removed placeIds and kept count.",
    inputSchema: { maxProfiles: num, maxAgeMs: num, confirm: z.boolean().optional() },
  }, async (a: Args) => {
    try {
      if (typeof profileStore.prune !== "function") {
        return textResult({ ok: false, error: "profile_prune unavailable: profile store has no prune()", code: "prune_unavailable" }, true);
      }
      const opts: { maxProfiles?: number; maxAgeMs?: number } = {};
      if (typeof a.maxProfiles === "number") opts.maxProfiles = a.maxProfiles;
      if (typeof a.maxAgeMs === "number") opts.maxAgeMs = a.maxAgeMs;
      const result = await profileStore.prune(opts);
      return textResult({ ok: true, ...spreadValue(result), result });
    } catch (e) {
      const code = (e as { code?: unknown } | null)?.code;
      return textResult({ ok: false, error: e instanceof Error ? e.message : String(e), code: typeof code === "string" && code ? code : "prune_failed" }, true);
    }
  });

  // --- Round2 gated loader jobs (kinds verbatim from roblox/loader.lua
  // HANDLERS; caps/probes in requirements.ts + REQUIRED above). ---
  regTool("fpscap_get", {
    description: "Read the executor FPS cap via getfpscap (loader fpscap_get job; gated on getfpscap). Returns {fpsCap}.",
    inputSchema: { ...jobArgs },
  }, async (a: Args) => jobTool("fpscap_get", "fpscap_get", a));
  regTool("fpscap_set", {
    description: "Set the executor FPS cap via setfpscap (loader fpscap_set job; gated on setfpscap). Restore the previous cap after benchmarks; the effect is executor-dependent and unverified beyond the call.",
    inputSchema: { value: z.number(), ...jobArgs },
  }, async (a: Args) => jobTool("fpscap_set", "fpscap_set", a));
  regTool("thread_identity_get", {
    description: "Read the calling thread identity via getthreadidentity (loader thread_identity_get job; gated on getthreadidentity). Returns {identity}.",
    inputSchema: { ...jobArgs },
  }, async (a: Args) => jobTool("thread_identity_get", "thread_identity_get", a));
  regTool("thread_identity_set", {
    description: "Set the calling thread identity via setthreadidentity (loader thread_identity_set job; gated on setthreadidentity). RISK: raising/lowering identity changes what the game/executor permits for later privileged calls.",
    inputSchema: { value: z.number(), ...jobArgs },
  }, async (a: Args) => jobTool("thread_identity_set", "thread_identity_set", a));
  regTool("actors_list", {
    description: "List parallel Luau actors via getactors (loader actors_list job; gated on getactors; checkparallel presence reported when available). Capped by limit (default 50).",
    inputSchema: { limit: num, ...jobArgs },
  }, async (a: Args) => jobTool("actors_list", "actors_list", a));
  regTool("metatable_inspect", {
    description: "READ-ONLY raw-metatable inspection via getrawmetatable/isreadonly (loader metatable_inspect job; gated on getrawmetatable): hasMetatable, readonly, __index type, and capped string keys for an instance path (or target:\"table\"). Never mutates metatables.",
    inputSchema: { path: str, target: str, limit: num, ...jobArgs },
  }, async (a: Args) => jobTool("metatable_inspect", "metatable_inspect", a));
  regTool("hidden_props", {
    description: "Read hidden properties via gethiddenproperty (loader hidden_props job; gated on gethiddenproperty) with isscriptable flags when available. Writes via sethiddenproperty happen ONLY with setHidden:true plus a values map (property -> value).",
    inputSchema: { path: z.string(), properties: z.array(z.string()), setHidden: z.boolean().optional(), values: z.unknown().optional(), limit: num, ...jobArgs },
  }, async (a: Args) => jobTool("hidden_props", "hidden_props", a));
  regTool("signal_extras", {
    description: "Inspect a signal on an instance (loader signal_extras job): resolved signal type plus OPTIONAL executor extras — getsignalarguments arguments, replicatesignal presence, and setconnectionenabled toggling when enabled is passed (connectionIndex optional). Missing extras return structured skipped reasons, never a crash.",
    inputSchema: { path: z.string(), signalName: z.string(), enabled: z.boolean().optional(), connectionIndex: num, ...jobArgs },
  }, async (a: Args) => jobTool("signal_extras", "signal_extras", a));
  regTool("teleport_queue_read", {
    description: "Read the executor teleport queue via getteleportqueue (loader teleport_queue_read job; gated on getteleportqueue). Returns capped serialized {queue, count, truncated}.",
    inputSchema: { limit: num, ...jobArgs },
  }, async (a: Args) => jobTool("teleport_queue_read", "teleport_queue_read", a));
  regTool("teleport_queue_clear", {
    description: "Clear the executor teleport queue (loader teleport_queue_clear job; gated on clearteleportqueue/clear_teleport_queue, whichever spelling the executor provides). Returns {cleared, via}.",
    inputSchema: { ...jobArgs },
  }, async (a: Args) => jobTool("teleport_queue_clear", "teleport_queue_clear", a));
  regTool("script_provenance", {
    description: "Best-effort script provenance (loader script_provenance job; gated on getcallingscript/getscriptfromthread): calling script and script-from-current-thread, each reported as-is (nil outside a call/hook context) or as a skipped reason when the executor API is absent.",
    inputSchema: { ...jobArgs },
  }, async (a: Args) => jobTool("script_provenance", "script_provenance", a));
  regTool("status_pill", {
    description: "Show or hide the loader status pill (\"RobloxMCPStatus\" ScreenGui in LocalPlayer.PlayerGui; loader status_pill job, pure Luau). show defaults true; pass show:false to destroy it (also destroyed on loader shutdown/reload takeover). Optional text label.",
    inputSchema: { show: z.boolean().optional(), text: str, ...jobArgs },
  }, async (a: Args) => jobTool("status_pill", "status_pill", a));
  regTool("ui_text", {
    description: "Collect visible UI text from the client via the loader ui_text job (ungated like status_pill; pure Luau GuiObject text scan). Root selection (MB-51): PlayerGui ONLY by default; CoreGui (which includes executor LoaderGate UI) is scanned only when includeCoreGui:true, and executor UI inside a gethui() CoreGui only when includeExecutorUi:true. `roots` overrides the selection explicitly. Optional limit and includeHidden (default false in the loader); returns the loader value passthrough.",
    inputSchema: {
      limit: num, includeHidden: z.boolean().optional(), includeCoreGui: z.boolean().optional(),
      includeExecutorUi: z.boolean().optional(), roots: z.union([z.string(), z.array(z.string())]).optional(),
      timeoutMs: num, client: str,
    },
  }, async (a: Args) => {
    const payload: Args = { ...a };
    if (a.roots === undefined) {
      // Pin the loader's root choice explicitly so the default is visible in the payload.
      payload.roots = a.includeCoreGui === true ? ["PlayerGui", "CoreGui"] : ["PlayerGui"];
      if (a.includeCoreGui !== true) payload.includeCoreGui = false;
    }
    return jobTool("ui_text", "ui_text", payload);
  });

  regTool("tool_search", {
    description: "Meta-search registered tools by name/description keywords; hits carry name, description truncated to 200 chars (+… and descriptionTruncated:true when longer), enabled, kind, and params (inputSchema keys), ranked name-hits first. Use instead of listing every tool.",
    inputSchema: { query: z.string(), limit: num },
  }, async (a: Args) => {
    const bad = limitInvalid("tool_search", a.limit);
    if (bad) return bad;
    const query = typeof a.query === "string" ? a.query : "";
    const terms = query.toLowerCase().split(/[^a-z0-9_]+/).filter(Boolean);
    const limit = typeof a.limit === "number" ? Math.floor(a.limit) : 25;
    const ev = currentEnablement();
    const enabledMap = new Map(ev.tools.map((t) => [t.name, t.enabled]));
    const scored: Array<{ name: string; description: string; enabled: boolean; kind?: string; score: number }> = [];
    for (const name of handles.keys()) {
      const description = toolDescriptions.get(name) ?? "";
      const hayName = name.toLowerCase(); const hayDesc = description.toLowerCase();
      let score = 0;
      for (const term of terms) {
        if (hayName.includes(term)) score += 3;
        if (hayDesc.includes(term)) score += 1;
      }
      if (terms.length === 0 || score > 0) scored.push({ name, description, enabled: enabledMap.get(name) ?? handles.get(name)?.enabled ?? true, kind: TOOL_REQUIREMENTS[name]?.kind, score });
    }
    scored.sort((x, y) => y.score - x.score || x.name.localeCompare(y.name));
    // Hit descriptions are cut to ~200 chars (honest … + descriptionTruncated
    // marker only when cut) and each hit gains its param names; ranking,
    // enabled/kind fields and totals are unchanged.
    const tools = scored.slice(0, limit).map(({ score: _score, name, description, enabled, kind }) => {
      const cut = description.length > 200;
      return {
        name,
        description: cut ? `${description.slice(0, 200)}…` : description,
        ...(cut ? { descriptionTruncated: true } : {}),
        enabled,
        ...(kind !== undefined ? { kind } : {}),
        params: toolParams.get(name) ?? [],
      };
    });
    return textResult({ ok: true, query, count: tools.length, totalCount: scored.length, totalRegistered: handles.size, truncated: scored.length > tools.length, tools });
  });

  // --- MCP resources (SDK registerResource; verified in @modelcontextprotocol/sdk mcp.d.ts) ---
  try {
    const srv = server as unknown as {
      registerResource?: (name: string, uriOrTemplate: unknown, config: unknown, cb: unknown) => unknown;
    };
    if (typeof srv.registerResource === "function") {
      srv.registerResource(
        "roblox-place-profile",
        new ResourceTemplate("roblox://place/{placeId}", { list: undefined }),
        { mimeType: "application/json", description: "Stored GameProfile JSON for a placeId (404-ish error JSON when no profile is stored)." },
        async (_uri: unknown, variables: Record<string, unknown>) => {
          const rawId = Array.isArray(variables.placeId) ? variables.placeId[0] : variables.placeId;
          const placeId = String(rawId ?? "");
          let profile: unknown = null;
          try { profile = await profileStore.get(placeId); } catch { profile = null; }
          const body = profile === null || profile === undefined
            ? { ok: false, code: "not_found", error: `no stored profile for place ${placeId}`, placeId }
            : profile;
          return { contents: [{ uri: `roblox://place/${placeId}`, mimeType: "application/json", text: JSON.stringify(body, null, 2) }] };
        },
      );
      srv.registerResource(
        "roblox-script-library",
        new ResourceTemplate("roblox://library/{name}", { list: undefined }),
        { mimeType: "text/plain", description: "Script-library source for a saved script name (404-ish error text when missing)." },
        async (_uri: unknown, variables: Record<string, unknown>) => {
          const rawName = Array.isArray(variables.name) ? variables.name[0] : variables.name;
          const name = decodeURIComponent(String(rawName ?? ""));
          let text: string;
          let mimeType = "text/plain";
          try {
            if (typeof library.get === "function") {
              const rec = await library.get(name);
              text = rec === null || rec === undefined
                ? JSON.stringify({ ok: false, code: "not_found", error: `no library script named ${name}`, name }, null, 2)
                : typeof rec.source === "string" ? rec.source : JSON.stringify(rec, null, 2);
              if (rec && typeof rec.source !== "string") mimeType = "application/json";
            } else {
              text = JSON.stringify({ ok: false, code: "library_get_unavailable", error: "script library does not expose get()", name }, null, 2);
              mimeType = "application/json";
            }
          } catch (e) {
            text = JSON.stringify({ ok: false, code: "library_error", error: e instanceof Error ? e.message : String(e), name }, null, 2);
            mimeType = "application/json";
          }
          return { contents: [{ uri: `roblox://library/${encodeURIComponent(name)}`, mimeType, text }] };
        },
      );
      srv.registerResource(
        "roblox-clients",
        "roblox://clients",
        { mimeType: "application/json", description: "Connected bridge clients + status JSON." },
        async () => {
          let status: unknown = null;
          try { status = bridge.clientStatus(); } catch { status = null; }
          return { contents: [{ uri: "roblox://clients", mimeType: "application/json", text: JSON.stringify({ ok: true, clients: bridgeClientsOf(bridgeLike) ?? [], status }, null, 2) }] };
        },
      );
      srv.registerResource(
        "roblox-place-remotes",
        new ResourceTemplate("roblox://remotes/{placeId}", { list: undefined }),
        { mimeType: "application/json", description: "Stored GameProfile remote inventory (inventories.remotes) for a placeId as JSON." },
        async (_uri: unknown, variables: Record<string, unknown>) => {
          const rawId = Array.isArray(variables.placeId) ? variables.placeId[0] : variables.placeId;
          const placeId = String(rawId ?? "");
          let profile: unknown = null;
          try { profile = await profileStore.get(placeId); } catch { profile = null; }
          if (profile === null || profile === undefined) {
            const body = { ok: false, code: "not_found", error: `no stored profile for place ${placeId}`, placeId, remotes: [], count: 0 };
            return { contents: [{ uri: `roblox://remotes/${placeId}`, mimeType: "application/json", text: JSON.stringify(body, null, 2) }] };
          }
          const rec = profile as Record<string, unknown>;
          const inv = (rec.inventories !== null && typeof rec.inventories === "object") ? rec.inventories as Record<string, unknown> : {};
          const remotes = Array.isArray(inv.remotes) ? inv.remotes : Array.isArray(rec.remotes) ? rec.remotes : [];
          const body = { ok: true, placeId, remotes, count: remotes.length };
          return { contents: [{ uri: `roblox://remotes/${placeId}`, mimeType: "application/json", text: JSON.stringify(body, null, 2) }] };
        },
      );
      srv.registerResource(
        "roblox-place-scripts",
        new ResourceTemplate("roblox://scripts/{placeId}", { list: undefined }),
        { mimeType: "application/json", description: "Script corpus metadata list for a placeId (metadata only, no sources) as JSON." },
        async (_uri: unknown, variables: Record<string, unknown>) => {
          const rawId = Array.isArray(variables.placeId) ? variables.placeId[0] : variables.placeId;
          const placeId = String(rawId ?? "");
          let body: Record<string, unknown>;
          try {
            if (typeof corpus.list !== "function") {
              body = { ok: false, code: "corpus_list_unavailable", error: "script corpus does not expose list()", placeId, scripts: [], count: 0 };
            } else {
              const scripts = await corpus.list(placeId);
              const arr = Array.isArray(scripts) ? scripts : [];
              body = { ok: true, placeId, scripts: arr, count: arr.length };
            }
          } catch (e) {
            body = { ok: false, code: "corpus_error", error: e instanceof Error ? e.message : String(e), placeId, scripts: [], count: 0 };
          }
          return { contents: [{ uri: `roblox://scripts/${placeId}`, mimeType: "application/json", text: JSON.stringify(body, null, 2) }] };
        },
      );
      srv.registerResource(
        "roblox-tools",
        "roblox://tools",
        { mimeType: "application/json", description: "Tools status JSON (dynamic enablement, per-tool enabled/reasons, probe summaries)." },
        async () => {
          let payload: Record<string, unknown>;
          try { payload = toolsStatusPayload(); } catch (e) { payload = { ok: false, error: e instanceof Error ? e.message : String(e) }; }
          return { contents: [{ uri: "roblox://tools", mimeType: "application/json", text: JSON.stringify(payload, null, 2) }] };
        },
      );
      srv.registerResource(
        "roblox-cookbook",
        "roblox://cookbook",
        { mimeType: "application/json", description: "Cookbook recipes index/entries JSON (ids, titles, when-to-use, tools, Luau snippets, notes)." },
        async () => {
          return { contents: [{ uri: "roblox://cookbook", mimeType: "application/json", text: JSON.stringify({ ok: true, count: COOKBOOK.length, entries: COOKBOOK }, null, 2) }] };
        },
      );
    }
  } catch { /* resources are additive; never block tool registration (fake servers in tests lack registerResource) */ }

  // --- MCP prompts (SDK registerPrompt, verified in mcp.d.ts:
  // registerPrompt(name, {title?, description?, argsSchema?}, cb) returning
  // {messages:[{role, content:{type:"text", text}}]}). Guarded like the
  // resources block so fake servers in tests (no registerPrompt) don't break.
  try {
    const srv = server as unknown as {
      registerPrompt?: (name: string, config: unknown, cb: unknown) => unknown;
    };
    if (typeof srv.registerPrompt === "function") {
      srv.registerPrompt(
        "analyze-game",
        {
          title: "Analyze game",
          description: "Guided flow: selftest -> capabilities -> game_info -> harvest -> profile report.",
          argsSchema: { placeId: z.string().optional() },
        },
        async (args: { placeId?: string }) => ({
          messages: [{
            role: "user",
            content: {
              type: "text",
              text: [
                "Analyze this Roblox game end to end, in order, and report what you find (never guess executor APIs that the scan did not report):",
                `1. Confirm the place: executor_selftest (presence tier) against the connected client${args?.placeId ? ` for place ${args.placeId}` : ""}.`,
                "2. executor_capabilities to cache the capability scan, then executor_tools_status to see which gated tools the scan/probes actually enable.",
                "3. game_info for place/game/job identity and the player/camera summary.",
                "4. scripts_harvest" + (args?.placeId ? ` with placeId ${args.placeId}` : " with the placeId from game_info") + " to bulk-decompile, analyze, and ingest the game profile (bounded; resumable via its manifest).",
                "5. game_profile_report" + (args?.placeId ? ` for place ${args.placeId}` : " for that placeId") + " (and coverage_report) for the rendered profile/coverage verdicts.",
                "If any step gate-blocks, surface the exact missing capability/probe reason and the suggested next step instead of improvising a call.",
              ].join("\n"),
            },
          }],
        }),
      );
      srv.registerPrompt(
        "dump-game",
        {
          title: "Dump game",
          description: "Guided flow: one game_dump bundle (live parts + bounded harvest + profile report + coverage).",
          argsSchema: { placeId: z.string().optional() },
        },
        async (args: { placeId?: string }) => ({
          messages: [{
            role: "user",
            content: {
              type: "text",
              text: [
                "Dump this Roblox game into a single bundle and summarize it:",
                `1. Call game_dump${args?.placeId ? ` with placeId ${args.placeId}` : ""} and include:{harvest:true, profile:true, report:true, coverage:true} (bounded harvest; live parts degrade to caveats when the client is unavailable).`,
                "2. Report the bundle sections (gameInfo, histogram, services, remotes, harvest summary, profileReport, coverage) and list every caveat verbatim — caveats are honest gaps, not failures to hide.",
                "3. If profileReport is missing because the profile is not stored yet, say so and offer to run scripts_harvest first, then re-dump.",
              ].join("\n"),
            },
          }],
        }),
      );
      srv.registerPrompt(
        "cookbook",
        {
          title: "Cookbook",
          description: "Roblox MCP cookbook recipes: pass id for one recipe's full text, or no id for the index list.",
          argsSchema: { id: z.string().optional() },
        },
        async (args: { id?: string }) => {
          const entry = args?.id ? findCookbookEntry(args.id) : undefined;
          const text = entry
            ? [
                `# ${entry.title} (${entry.id})`,
                entry.when,
                `Tools: ${entry.tools.join(", ")}`,
                ...(entry.luau ? ["```luau", entry.luau, "```"] : []),
                ...(entry.notes ?? []).map((n) => `- ${n}`),
              ].join("\n")
            : args?.id
              ? `Unknown cookbook entry "${args.id}". Available: ${COOKBOOK.map((e) => e.id).join(", ")}`
              : [
                  "Roblox MCP cookbook recipes (pass id to cookbook prompt for the full recipe):",
                  ...COOKBOOK.map((e) => `- ${e.id}: ${e.title} — ${e.when}`),
                ].join("\n");
          return {
            messages: [{
              role: "user",
              content: { type: "text", text },
            }],
          };
        },
      );
    }
  } catch { /* prompts are additive; never block tool registration (fake servers in tests lack registerPrompt) */ }

  // ---------------------------------------------------------------------------
  // Meta tools (dynamic enablement; ALWAYS enabled)
  // ---------------------------------------------------------------------------

  regTool("executor_selftest", {
    description: "Run the capability probe suite against the target client (default: authoritative/selected client) and re-apply probe-driven tool enablement. deep:true also runs behavioral (decompile/Drawing) probes.",
    inputSchema: { client: str, deep: z.boolean().optional() },
  }, async (a: Args) => {
    const target = resolveClientKey(bridgeLike, clientOf(a));
    const runner = deps.probeRunner ?? null;
    if (!target) return textResult({ ok: false, error: "no client connected: cannot run probes", clientKey: null, tools_status: toolsStatusPayload() }, true);
    if (!runner) return textResult({ ok: false, error: "probe runner unavailable (no ProbeRunner wired)", clientKey: target, tools_status: toolsStatusPayload() }, true);
    try {
      const caps = bridgeCapabilitiesFor(bridgeLike, target, capabilitiesByClient);
      const scanVersion = caps ? computeScanVersion(caps) : "unscanned";
      const deep = a.deep === true;
      const report = await runner.runForClient(target, scanVersion, { deep });
      probeReports.set(target, report);
      const applied = applyCurrentEnablement();
      const ev = currentEnablement(target);
      const dq = report.probes.find((p) => p.name === "probe.decompile_quality");
      // A-L1: a shallow run (deep:false) skips behavioral-tier probes; say so
      // explicitly so a presence-only pass is never read as full certification.
      const scopeCaveats = deep
        ? []
        : ["shallow run (deep:false): behavioral-tier probes (decompile, Drawing) were not run; pass deep:true to exercise them"];
      return textResult({
        ok: true, clientKey: target, scanVersion, deep,
        scope: deep ? "presence+behavioral" : "presence",
        ...(scopeCaveats.length > 0 ? { caveats: scopeCaveats } : {}),
        ...(dq ? { decompileQuality: { status: dq.status, ...(dq.detail ? { detail: dq.detail } : {}) } } : {}),
        report, probes: report.probes, summary: report.summary,
        enablement: {
          dynamicTools: applied.ev.dynamicTools, authoritativeKey: applied.ev.authoritativeKey,
          enabled: applied.ev.enabled, disabled: applied.ev.disabled,
          targetTools: ev.tools, changed: applied.changed,
        },
      });
    } catch (e) { return textResult({ ok: false, error: e instanceof Error ? e.message : String(e), clientKey: target }, true); }
  });

  regTool("executor_tools_status", {
    description: "Dynamic tool enablement status: per-tool enabled state + reasons, connected clients, latest probe summary per client, and whether dynamic listing is on. summaryOnly:true returns only {ok,dynamicTools,authoritativeKey,enabledCount,disabledCount,disabled:[names],probesPending?,probesSummary?}.",
    inputSchema: { summaryOnly: z.boolean().optional() },
  }, async (a: Args) => {
    const full = toolsStatusPayload();
    if (a.summaryOnly !== true) return textResult(full);
    const tools = Array.isArray(full.tools) ? full.tools as Array<{ name: string; enabled: boolean }> : [];
    const authoritativeKey = typeof full.authoritativeKey === "string" ? full.authoritativeKey : null;
    const probes = (full.probes !== null && typeof full.probes === "object") ? full.probes as Record<string, { summary?: unknown; scanVersion?: unknown }> : {};
    const authProbe = authoritativeKey ? probes[authoritativeKey] : undefined;
    const runner = deps.probeRunner ?? null;
    const dynamicOn = deps.dynamicTools ?? dynamicToolsEnabled();
    const probesPending = dynamicOn && runner !== null && authoritativeKey !== null && authProbe === undefined;
    return textResult({
      ok: true,
      dynamicTools: full.dynamicTools,
      authoritativeKey: full.authoritativeKey,
      enabledCount: full.enabledCount,
      disabledCount: full.disabledCount,
      disabled: tools.filter((t) => !t.enabled).map((t) => t.name),
      ...(probesPending ? { probesPending: true } : {}),
      ...(authProbe?.summary !== undefined ? { probesSummary: authProbe.summary } : {}),
    });
  });

  // --- FIX-15 wiring: attachment/wait, live network, grep, registry/signal
  // introspection, remote watch alias, and job poll alias. All additions are
  // additive: existing tool names/behaviour are unchanged. ---
  const bridgeWithWait = bridgeLike as BridgeLike & {
    waitForClient?: (opts?: Record<string, unknown>) => Promise<Record<string, unknown>>;
    attachmentState?: () => Record<string, unknown>;
  };

  regTool("bridge_attach", {
    description: "Report bridge health/attachment: {attached, attachment, clients}. When the bridge exposes attachmentState() its authoritative state (protocol version, connected/attached counts, heartbeat age) is returned verbatim; otherwise state is derived from the connected client list. Optional waitMs/timeoutMs waits for attachment via bridge.waitForClient when available.",
    inputSchema: { waitMs: num, timeoutMs: num, client: str },
  }, async (a: Args) => {
    let attachment: Record<string, unknown> | null = null;
    if (typeof bridgeWithWait.attachmentState === "function") {
      try {
        const state = bridgeWithWait.attachmentState.call(bridge);
        if (state !== null && typeof state === "object" && !Array.isArray(state)) attachment = state;
      } catch { /* derive below */ }
    }
    const clients = bridgeClientsOf(bridgeLike);
    if (attachment === null) {
      const connected = Array.isArray(clients) ? clients.length : 0;
      const attachedClients = Array.isArray(clients)
        ? clients.filter((c) => c !== null && typeof c === "object" && (c as Record<string, unknown>).attached === true).length : 0;
      attachment = {
        attached: connected > 0,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        connectedClients: connected,
        attachedClients,
      };
    }
    // Optional bounded wait: only when the caller asked and state is not ready.
    const waitMs = typeof a.waitMs === "number" ? a.waitMs : typeof a.timeoutMs === "number" ? a.timeoutMs : undefined;
    if (typeof waitMs === "number" && waitMs > 0 && attachment.attached !== true && typeof bridgeWithWait.waitForClient === "function") {
      try {
        const waited = await bridgeWithWait.waitForClient.call(bridge, { timeoutMs: Math.floor(Math.min(30_000, waitMs)), requireReady: false });
        if (waited && typeof waited === "object") {
          const st = waited.status as Record<string, unknown> | undefined;
          if (st && typeof st.attachment === "object" && st.attachment !== null) attachment = st.attachment as Record<string, unknown>;
        }
      } catch { /* keep the derived state */ }
    }
    const bridgePort = (bridgeLike as BridgeLike & { port?: number }).port;
    return textResult({
      ok: true,
      attached: attachment.attached === true,
      attachment,
      clients,
      // Actionable recovery instead of a bare "not attached": exact loader URL
      // (protocol 14) to paste into the executor, or wait_for_client to block.
      ...(attachment.attached === true ? {} : {
        hint: `No attached Roblox client yet. Paste the loader into your executor — GET http://127.0.0.1:${typeof bridgePort === "number" ? bridgePort : 8787}/loader.lua (protocol ${BRIDGE_PROTOCOL_VERSION}) — execute it once, and this bridge attaches automatically (heartbeat + capabilities scan). Or call wait_for_client to block until a client attaches.`,
      }),
      ...(typeof a.client === "string" && a.client.length > 0 ? { client: a.client } : {}),
    });
  });

  regTool("wait_for_client", {
    description: "Wait for a connected (optionally selected) Roblox client session. Delegates to bridge.waitForClient when the bridge exposes it (event-driven wake-ups, typed wait_timeout on expiry); otherwise polls the bridge client list until timeoutMs (default 15000). Returns {connected, attached, client, status, waitedMs}.",
    inputSchema: { timeoutMs: num, pollIntervalMs: num, client: str, clientKey: str, requireReady: z.boolean().optional() },
  }, async (a: Args) => {
    const timeoutMs = typeof a.timeoutMs === "number" && Number.isFinite(a.timeoutMs) && a.timeoutMs > 0
      ? Math.floor(Math.min(120_000, a.timeoutMs)) : 15_000;
    const clientKey = typeof a.client === "string" && a.client.length > 0 ? a.client
      : (typeof a.clientKey === "string" && a.clientKey.length > 0 ? a.clientKey : undefined);
    const pollIntervalMs = typeof a.pollIntervalMs === "number" && Number.isFinite(a.pollIntervalMs) && a.pollIntervalMs > 0
      ? Math.floor(Math.min(1000, Math.max(5, a.pollIntervalMs))) : 100;
    if (typeof bridgeWithWait.waitForClient === "function") {
      try {
        const opts: Record<string, unknown> = { timeoutMs, requireReady: a.requireReady === true };
        if (clientKey !== undefined) opts.clientKey = clientKey;
        if (typeof a.pollIntervalMs === "number") opts.pollIntervalMs = pollIntervalMs;
        const r = await bridgeWithWait.waitForClient.call(bridge, opts);
        if (r && r.timedOut === true) {
          return textResult({
            ok: false, error: `wait_for_client timed out after ${typeof r.waitedMs === "number" ? r.waitedMs : timeoutMs}ms`,
            code: "wait_timeout", timedOut: true, waitedMs: typeof r.waitedMs === "number" ? r.waitedMs : timeoutMs,
            ...(r.status !== undefined ? { status: r.status } : {}),
          }, true);
        }
        if (r && r.aborted === true) {
          return textResult({ ok: false, error: "wait_for_client aborted", code: "wait_aborted", timedOut: false, aborted: true }, true);
        }
        const client = (r && r.client !== null && typeof r.client === "object") ? r.client as Record<string, unknown> : null;
        const status = (r && r.status !== null && typeof r.status === "object") ? r.status as Record<string, unknown> : null;
        const stAttach = status && typeof status.attachment === "object" && status.attachment !== null
          ? status.attachment as Record<string, unknown> : null;
        return textResult({
          ok: true,
          connected: r?.connected === true,
          attached: client?.attached === true || stAttach?.attached === true,
          client,
          status,
          waitedMs: typeof r?.waitedMs === "number" ? r.waitedMs : 0,
        });
      } catch (e) {
        const code = (e as { code?: unknown } | null)?.code;
        if (code === "wait_timeout") {
          return textResult({ ok: false, error: e instanceof Error ? e.message : "wait timed out", code: "wait_timeout", timedOut: true }, true);
        }
        return codedErrorResult(e);
      }
    }
    // Polling fallback for bridges without waitForClient.
    const start = Date.now();
    for (;;) {
      const current = bridgeClientsOf(bridgeLike);
      const match = Array.isArray(current) ? current.find((c) => {
        if (c === null || typeof c !== "object") return false;
        const rec = c as Record<string, unknown>;
        if (clientKey !== undefined && rec.clientKey !== clientKey) return false;
        if (a.requireReady === true && rec.ready !== true && rec.connected !== true) return false;
        return rec.connected === true || rec.state === "connected";
      }) : undefined;
      if (match) {
        return textResult({
          ok: true, connected: true,
          attached: (match as Record<string, unknown>).attached === true,
          client: match, clients: current, waitedMs: Date.now() - start,
        });
      }
      const waited = Date.now() - start;
      if (waited >= timeoutMs) {
        return textResult({ ok: false, error: `wait_for_client timed out after ${waited}ms`, code: "wait_timeout", timedOut: true, waitedMs: waited }, true);
      }
      await new Promise<void>((done) => setTimeout(done, Math.min(pollIntervalMs, timeoutMs - waited)));
    }
  });

  regTool("network_list", {
    description: "Loader network_list: Network-module endpoints (≠remote_list raw DataModel view). Items {name(resolved if available),networkName,liveName,remotePath/path,class,method,direction:\"out\",blanked} +view:\"network-module\",network alias,byClass,blankedResolved,filter. offset/numeric-cursor paging; offset/pageSize/hasMore/nextOffset/cursor/pagingNote mirrored top-level. fields/summaryOnly/maxChars projections tools-side only (payload untouched); maxChars item-boundary (valid JSON array), truncation reported; unknown fields→caveats/unknownFields.",
    inputSchema: { filter: str, limit: num, offset: num, cursor: z.union([z.string(), z.number()]).optional(), timeoutMs: num, client: str, fields: z.array(z.string()).optional(), summaryOnly: z.boolean().optional(), maxChars: num },
  }, async (a: Args) => {
    const bad = limitInvalid("network_list", a.limit);
    if (bad) return bad;
    const res = await jobTool("network_list", "network_list", stripProjection(a), typeof a.timeoutMs === "number" ? a.timeoutMs : undefined);
    // unwrapListResult unwraps `remotes`; preserve the network-module extras on the body.
    return unwrapListResult(res, "remotes", projOf(a));
  });

  regTool("network_fire", {
    description: "Fire/call a network remote by path, remotePath or name (aliases canonicalized into payload.path). Requires args array (or omit for zero args). Never fabricates a target: missing path/remotePath/name fails typed with code invalid_argument before dispatch.",
    inputSchema: { path: str, remotePath: str, name: str, args: z.array(z.unknown()).optional(), timeoutMs: num, client: str, broadcast: z.boolean().optional() },
  }, async (a: Args) => {
    const target = typeof a.path === "string" && a.path.length > 0 ? a.path
      : typeof a.remotePath === "string" && a.remotePath.length > 0 ? a.remotePath
      : typeof a.name === "string" && a.name.length > 0 ? a.name : undefined;
    if (target === undefined) return errResult("network_fire requires a target (path, remotePath, or name)", "invalid_argument");
    const { remotePath: _rp, name: _n, ...rest } = stripTimeout(a);
    return jobTool("network_fire", "network_fire", { ...rest, path: target }, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined);
  });

  regTool("script_grep", {
    description: "Search live script BYTECODE constants for a query (getscriptbytecode gate; decompile not required). `query` is canonical; pattern/text are accepted aliases. Optional roots (resolved script subtrees), caseSensitive, excludePlayersCharacters/excludeCharacterDuplicates, limit and maxMatchesPerScript. Returns matches with scriptPath/snippet/offset plus totalCount/truncated/scriptsScanned.",
    inputSchema: {
      query: str, pattern: str, text: str,
      roots: z.array(z.string()).optional(), caseSensitive: z.boolean().optional(),
      excludePlayersCharacters: z.boolean().optional(), excludeCharacterDuplicates: z.boolean().optional(),
      limit: num, maxMatchesPerScript: num, timeoutMs: num, client: str,
    },
  }, async (a: Args) => {
    const query = typeof a.query === "string" && a.query.length > 0 ? a.query
      : typeof a.pattern === "string" && a.pattern.length > 0 ? a.pattern
      : typeof a.text === "string" && a.text.length > 0 ? a.text : undefined;
    if (query === undefined) return errResult("script_grep requires query (or pattern/text)", "invalid_argument");
    const { pattern: _p, text: _t, ...rest } = stripTimeout(a);
    return unwrapListResult(
      await jobTool("script_grep", "script_grep", { ...rest, query }, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined),
      "matches",
    );
  });

  regTool("registry_table", {
    description: "Inspect the Luau registry via a safe server-side handle (getreg gate). Accepts handle/index/key/keys (incl. the numeric index from registry_find) and optional depth/limit; with member/name it serializes that member only, and invokes it only when invoke:true or action:'call' (args passed through). Values are serialized with cycle/depth caps, Instances reduced to {__instance,class,path}, functions expanded to upvalue graphs. Never returns a raw pointer.",
    // registry_find returns a numeric `index`; accept it directly so the
    // output of one tool can be pasted into the next without retyping it.
    // member/invoke/action/args must be declared or the SDK strips them
    // before dispatch (loader reads payload.member/invoke/action/args).
    inputSchema: {
      handle: str, alias: str, index: z.union([z.string(), z.number()]).optional(), key: z.union([z.string(), z.number()]).optional(),
      keys: z.array(z.string()).optional(), member: str, name: str, invoke: z.boolean().optional(), action: str,
      args: z.array(z.unknown()).optional(), kind: str, depth: num, limit: num, timeoutMs: num, client: str,
      confirm: z.boolean().optional(),
    },
  }, async (a: Args) => {
    const bad = limitInvalid("registry_table", a.limit);
    if (bad) return bad;
    if (a.depth !== undefined && (typeof a.depth !== "number" || !Number.isFinite(a.depth) || a.depth < 0)) {
      return errResult(`registry_table: depth must be a finite number >= 0 (got ${String(a.depth)})`, "invalid_argument");
    }
    return jobTool("registry_table", "registry_table", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined);
  });

  regTool("connections_of", {
    description: "List connections on a signal/path or remote via getconnections (gate). Addressing: path/remotePath/name/target; signal selection: signal/event (`signalName` kept as a deprecated alias, normalized to signal). listen:true installs a Connect-hook tap for windowMs when getconnections is unavailable. Returns {connections,totalCount,truncated,remotePath}.",
    inputSchema: {
      path: str, remotePath: str, name: str, target: str, signal: str, event: str, signalName: str, instance: str,
      limit: num, listen: z.boolean().optional(), windowMs: num, timeoutMs: num, client: str,
    },
  }, async (a: Args) => {
    const bad = limitInvalid("connections_of", a.limit);
    if (bad) return bad;
    // Loader reads payload.signal/event; keep the old signalName alias working
    // by normalizing it here (it was previously stripped/ignored).
    const payload: Args = { ...a };
    if (typeof payload.signal !== "string" && typeof a.signalName === "string") payload.signal = a.signalName;
    return jobTool("connections_of", "connections_of", payload, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined);
  });

  regTool("upvalues", {
    description: "Read a function's upvalues via getupvalues/debug.getupvalues (gate). Resolution: registry index (`index`, number or numeric string, as emitted by registry_find), a reg_* handle from registry_table (+ member) or alias/functionHandle, instance path+member/signal (first connected handler), or name[+member]; the function is never called. functionHandle/handle=\"fn_...\" (as minted by connections_of/search_gc/function_protos) resolves that closure directly; functions nested in the serialized upvalue graph carry their own functionHandle. MB-22: a bare numeric index is accepted in index/handle/alias; error messages distinguish an unknown reg_* handle from a bad-format handle and name the reg_* requirement. Values are serialized with the same depth/cycle caps as registry_table. Paging: offset (or numeric cursor) + limit slice the index-sorted list; the loader value carries count/totalCount/truncated/offset/limit/pageCount (limit:0 yields an empty page; a negative limit is a typed loader error).",
    // member/name/signal/index must be declared or the SDK strips them before
    // dispatch (loader resolves handle+member / index / path+signal).
    inputSchema: {
      handle: str, alias: str, functionHandle: str, path: str, remotePath: str, target: str,
      index: z.union([z.string(), z.number()]).optional(),
      member: str, name: str, signal: str, event: str, depth: num, limit: num, offset: num, cursor: z.union([z.string(), z.number()]).optional(), timeoutMs: num, client: str,
    },
  }, async (a: Args) => jobTool("upvalues", "upvalues", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  // ---------------------------------------------------------------------------
  // ai-assistance tools (Waves 1-3 of the ai-assistance plan). Each is a typed
  // wrapper whose loader job kind is the tool name; REQUIRED mirrors the
  // handler's own internal capability check.
  // ---------------------------------------------------------------------------
  regTool("module_dump", {
    description: "Require a ModuleScript in the client and serialize its export (loader module_dump job; DataModel only, ungated). require() runs the module's code, so optIn:true is mandatory and enforced before dispatch. timeoutMs bounds the require wait (loader clamps it to 10s; the bridge waits that clamped wait plus 5s grace, floor 30s, so the loader's abandonedThread result returns). Returns the loader result {ok,path,className,value,valueType,abandonedThread,...}.",
    inputSchema: { path: str, name: str, script: str, target: str, optIn: z.boolean().optional(), timeoutMs: num, client: str },
  }, async (a: Args) => {
    if (a.optIn !== true) return errResult("module_dump requires optIn:true - require() executes module code", "invalid_argument");
    // timeoutMs stays in the payload: the loader reads it as the require wait
    // (clamped 10s); dispatch adds 5s grace with a 30s floor so the
    // abandonedThread result returns instead of the bridge timing out first.
    const payload: Args = { ...a };
    delete payload.client;
    return dispatch("module_dump", payload, {
      gated: true, toolName: "module_dump", required: REQUIRED["module_dump"] ?? [],
      timeoutMs: typeof a.timeoutMs === "number" ? Math.max(30_000, Math.min(a.timeoutMs, 10_000) + 5_000) : 30_000, client: clientOf(a),
    });
  });

  regTool("modules_list", {
    description: "List ModuleScripts in the client as {name,className,path} (loader modules_list job; DataModel only, ungated, paged). Optional rootPath/path scopes the scan; pass the returned nextCursor back as cursor to continue paging.",
    inputSchema: { rootPath: str, path: str, limit: num, cursor: z.union([z.string(), z.number()]).optional(), timeoutMs: num, client: str },
  }, async (a: Args) => {
    const bad = limitInvalid("modules_list", a.limit);
    if (bad) return bad;
    return jobTool("modules_list", "modules_list", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined);
  });

  regTool("gui_buttons", {
    description: "Enumerate GuiButton descendants with name/className/path/text/visible (loader gui_buttons job; DataModel only, ungated). Default root is the local PlayerGui; pass path to scan another subtree. Capped by limit (loader default 200) with a truncated flag.",
    inputSchema: { path: str, limit: num, timeoutMs: num, client: str },
  }, async (a: Args) => {
    const bad = limitInvalid("gui_buttons", a.limit);
    if (bad) return bad;
    return jobTool("gui_buttons", "gui_buttons", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined);
  });

  regTool("nil_instances", {
    description: "List instances outside the DataModel via getnilinstances (gate: getnilinstances; loader nil_instances job). Paged with limit/cursor and an optional className filter; the loader soft-fails with ok:false when getnilinstances is absent.",
    inputSchema: { className: str, limit: num, cursor: z.union([z.string(), z.number()]).optional(), timeoutMs: num, client: str },
  }, async (a: Args) => {
    const bad = limitInvalid("nil_instances", a.limit);
    if (bad) return bad;
    return jobTool("nil_instances", "nil_instances", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined);
  });

  regTool("gethui_tree", {
    description: "Bounded instance tree of the executor's hidden UI container via gethui (gate: gethui; loader gethui_tree job). root defaults to \"gethui\"; pass root or path to traverse another subtree instead. Same depth/child/node bounds and echo fields as instance_tree.",
    inputSchema: { root: str, path: str, maxDepth: num, maxChildren: num, maxNodes: num, timeoutMs: num, client: str },
  }, async (a: Args) => {
    // The handler forces root="gethui" whenever root is nil and then ignores
    // path, so a path-only call is mapped onto root instead of dropped.
    const payload = stripTimeout(a);
    if (typeof payload.root !== "string" || payload.root.length === 0) {
      payload.root = typeof a.path === "string" && a.path.length > 0 ? a.path : "gethui";
    }
    delete payload.path;
    return dispatch("gethui_tree", payload, {
      gated: true, toolName: "gethui_tree", required: REQUIRED["gethui_tree"] ?? [],
      timeoutMs: typeof a.timeoutMs === "number" ? a.timeoutMs : undefined, client: clientOf(a),
    });
  });

  regTool("mouse_move", {
    description: "Move the mouse to screen pixels x,y (loader mouse_move job; gate VirtualInputManager/mousemoveabs/mousemoverel). relative:true reads x,y as a delta. Resolution order mirrors click: mousemoveabs/mousemoverel first, then VirtualInputManager. Moves the cursor without clicking.",
    inputSchema: { x: z.number(), y: z.number(), relative: z.boolean().optional(), timeoutMs: num, client: str },
  }, async (a: Args) => jobTool("mouse_move", "mouse_move", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  regTool("mouse_button", {
    description: "Press, release or click a mouse button (loader mouse_button job; gate VirtualInputManager/mouse1press/mouse2press/mouse1click/mouse2click). button is 1 (left) or 2 (right); action is down|up|click. Invalid values fail typed before dispatch; omitted fields take the loader's default.",
    inputSchema: { button: z.union([z.number(), z.string()]).optional(), action: str, timeoutMs: num, client: str },
  }, async (a: Args) => {
    if (a.action !== undefined && a.action !== "down" && a.action !== "up" && a.action !== "click") {
      return errResult(`mouse_button: action must be down|up|click (got ${String(a.action)})`, "invalid_argument");
    }
    const payload = stripTimeout(a);
    if (a.button !== undefined) {
      const b = typeof a.button === "number" ? a.button : Number(a.button);
      if (!Number.isFinite(b) || (b !== 1 && b !== 2)) {
        return errResult(`mouse_button: button must be 1 (left) or 2 (right) (got ${String(a.button)})`, "invalid_argument");
      }
      // Normalize to numeric so the loader never defaults a string/NaN to left.
      payload.button = b;
    }
    return dispatch("mouse_button", payload, {
      gated: true, toolName: "mouse_button", required: REQUIRED["mouse_button"] ?? [],
      timeoutMs: typeof a.timeoutMs === "number" ? a.timeoutMs : undefined, client: clientOf(a),
    });
  });

  regTool("players_snapshot", {
    description: "One-call snapshot of the client's players (loader players_snapshot job; engine APIs only, ungated): name, team, character path, Head/HumanoidRootPart positions, Humanoid health/maxHealth/alive, capped with a truncated flag. Replaces repeated instance_tree crawls when authoring target-selection code.",
    inputSchema: { timeoutMs: num, client: str },
  }, async (a: Args) => jobTool("players_snapshot", "players_snapshot", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  // Tagged Vector3 is what the loader's deserializeValue rebuilds; the 1..3
  // keys keep the same numbers visible to an array-style reader.
  function vectorTag(v: unknown): Record<string, unknown> | undefined {
    const p = toVec3(v);
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) return undefined;
    return { __type: "Vector3", x: p.x, y: p.y, z: p.z, 1: p.x, 2: p.y, 3: p.z };
  }
  regTool("workspace_raycast", {
    description: "Raycast the client workspace (loader workspace_raycast job; engine APIs only, ungated). origin and direction accept [x,y,z] or {x,y,z} and travel as the existing Vector3 deserialize tag; ignoreWater and filter ({instances, include/exclude}, passed through verbatim) are optional. Returns the hit instance path, position, normal and material, or hit:false when nothing is struck.",
    inputSchema: { origin: z.unknown().optional(), direction: z.unknown().optional(), ignoreWater: z.boolean().optional(), filter: z.unknown().optional(), timeoutMs: num, client: str },
  }, async (a: Args) => {
    const origin = vectorTag(a.origin);
    if (!origin) return errResult("workspace_raycast requires origin [x,y,z] (or {x,y,z})", "invalid_argument");
    const direction = vectorTag(a.direction);
    if (!direction) return errResult("workspace_raycast requires direction [x,y,z] (or {x,y,z})", "invalid_argument");
    const payload: Args = { ...stripTimeout(a), origin, direction };
    return dispatch("workspace_raycast", payload, {
      gated: true, toolName: "workspace_raycast", required: REQUIRED["workspace_raycast"] ?? [],
      timeoutMs: typeof a.timeoutMs === "number" ? a.timeoutMs : undefined, client: clientOf(a),
    });
  });

  // Function-inspection tools resolve a closure exactly like upvalues (handle /
  // functionHandle / registry index / path+member / signal / name) and never
  // call it.
  const fnResolution = {
    handle: str, alias: str, functionHandle: str, path: str, remotePath: str, target: str,
    index: z.union([z.string(), z.number()]).optional(),
    member: str, name: str, signal: str, event: str, connectionIndex: num, keyName: str,
    depth: num, limit: num, timeoutMs: num, client: str,
  };
  regTool("function_info", {
    description: "Inspect a function's debug.getinfo fields (source/short_src, linedefined, lastline, nups, nparams, isvararg, what, name) plus its functionHandle (gate: debug.getinfo/getinfo; loader function_info job). Same resolution args as upvalues (handle, functionHandle, index+member, path+member/signal, name); the function is never called.",
    inputSchema: { ...fnResolution },
  }, async (a: Args) => jobTool("function_info", "function_info", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  regTool("function_constants", {
    description: "Read a function's constants via debug.getconstants, falling back to an indexed debug.getconstant scan up to a cap (gate: debug.getconstants/debug.getconstant; loader function_constants job). Same resolution args as upvalues; the loader caps count and string length, and the function is never called.",
    inputSchema: { ...fnResolution },
  }, async (a: Args) => jobTool("function_constants", "function_constants", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  regTool("function_protos", {
    description: "List a function's child closures via debug.getprotos, each with its own minted functionHandle (gate: debug.getprotos; loader function_protos job). Same resolution args as upvalues; the child handles feed function_info/upvalues/script_decompile{functionHandle}.",
    inputSchema: { ...fnResolution },
  }, async (a: Args) => jobTool("function_protos", "function_protos", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  regTool("genv_get", {
    description: "Read getgenv()[key] from the client (gate: getgenv; loader genv_get job). Loader-internal keys (__ROBLOX_MCP_*, spy state, session stop flags, teleport-queue shadow) are refused loader-side with a typed error; values come back through the existing serialize tags with the loader's depth/size caps.",
    inputSchema: { key: z.string(), timeoutMs: num, client: str },
  }, async (a: Args) => jobTool("genv_get", "genv_get", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  regTool("genv_set", {
    description: "Write getgenv()[key] = value in the client (gate: getgenv; loader genv_set job). value uses the existing deserialize tags (Vector3/CFrame/Color3/Instance/...); loader-internal __ROBLOX_MCP_* keys and loader state are refused loader-side with a typed error. Use it to seed and read back your own script's config and counters.",
    inputSchema: { key: z.string(), value: z.unknown().optional(), timeoutMs: num, client: str },
  }, async (a: Args) => jobTool("genv_set", "genv_set", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  regTool("script_session_start", {
    description: "Start a long-lived client script session (gate: loadstring, like executor_compile; loader script_session_start job). id defaults to a minted session_<seq>; re-using a running id sets its stop flag first and reports replaced:true. Publishes getgenv().__ROBLOX_MCP_SESSIONS[id]={stop=false} before running so the chunk can poll its stop flag; loadstring + task.spawn returns {id, ok} immediately instead of blocking the job on the loop.",
    inputSchema: { id: str, code: z.string(), timeoutMs: num, client: str },
  }, async (a: Args) => jobTool("script_session_start", "script_session_start", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  regTool("script_session_stop", {
    description: "Ask a script session to stop by setting its stop flag (loader script_session_stop job; scan-exists - no gate, so a session stays stoppable even if loadstring later disappears). Cooperative: Luau threads cannot be hard-killed, so the chunk must poll its stop flag; the response reports stopRequested and, where coroutine.status(thread) is available, whether the thread is still running.",
    inputSchema: { id: z.string(), timeoutMs: num, client: str },
  }, async (a: Args) => jobTool("script_session_stop", "script_session_stop", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  regTool("script_session_list", {
    description: "List script sessions started through script_session_start (loader script_session_list job; scan-exists): id, startedAt, ageMs, running/stopRequested.",
    inputSchema: { timeoutMs: num, client: str },
  }, async (a: Args) => jobTool("script_session_list", "script_session_list", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  regTool("hook_inventory", {
    description: "One-glance inventory of MCP-owned hooks (remote_spy __namecall, flow recorder, teleport-queue shadow) plus AI-registered entries from getgenv().__ROBLOX_MCP_HOOKS__ (loader hook_inventory job; engine APIs only, ungated): id, kind, installedAt, active, the spy/flow session state, and a conflict warning when both __namecall hooks are active. Reporting only - no hook is installed or removed.",
    inputSchema: { timeoutMs: num, client: str },
  }, async (a: Args) => jobTool("hook_inventory", "hook_inventory", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  // --- Epic2 Audit-A client-job tools (loader HANDLERS verified; job kind
  // == tool name; REQUIRED mirrors the landed requirements gates). ---
  regTool("http_request", {
    description: "HTTP request from the client via loader http_request (gate: request/http_request/syn.request scanned; the loader also falls back to syn.http_request and the bridge polyfill request when present). url required; method defaults GET (uppercased by the loader); optional headers table and body (non-string bodies are stringified loader-side); timeoutMs bounds the bridge wait (validated by the loader when carried in a raw job payload, not forwarded into the executor request options). Returns {ok,status,body,headers,via}; transport failures surface as typed loader errors.",
    inputSchema: { url: z.string(), method: str, headers: z.unknown().optional(), body: z.unknown().optional(), ...jobArgs },
  }, async (a: Args) => {
    if (typeof a.url !== "string" || a.url.trim().length === 0) return errResult("http_request requires url (non-empty string)", "invalid_argument");
    return jobTool("http_request", "http_request", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined);
  });

  regTool("firesignal", {
    description: "Fire a signal via the executor firesignal (gate: firesignal): resolves the instance at path, reads inst[signalName], calls fn(signal, ...args). args is an optional JSON array passed through raw (no deserialize-tag rebuild). Returns {ok,fired:\"firesignal\",path,signalName}; resolution/call failures are typed loader errors.",
    inputSchema: { path: z.string(), signalName: z.string(), args: z.array(z.unknown()).optional(), ...jobArgs },
  }, async (a: Args) => jobTool("firesignal", "firesignal", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  regTool("replicatesignal", {
    description: "Replicate a signal via the executor replicatesignal (gate: replicatesignal): resolves the instance at path, reads inst[signalName], calls fn(signal, ...args). args is an optional JSON array passed through raw. Returns {ok,fired:\"replicatesignal\",path,signalName}; failures are typed loader errors.",
    inputSchema: { path: z.string(), signalName: z.string(), args: z.array(z.unknown()).optional(), ...jobArgs },
  }, async (a: Args) => jobTool("replicatesignal", "replicatesignal", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  regTool("fireclickdetector", {
    description: "Fire a ClickDetector via the executor fireclickdetector (gate: fireclickdetector): calls fn(detector, distance?, event?) when distance/event are given, falling back loader-side to fn(detector) if that shape fails. Returns {ok,fired:\"fireclickdetector\",path[,distance,event]}.",
    inputSchema: { path: z.string(), distance: num, event: str, ...jobArgs },
  }, async (a: Args) => jobTool("fireclickdetector", "fireclickdetector", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  regTool("fireproximityprompt", {
    description: "Fire a ProximityPrompt via the executor fireproximityprompt (gate: fireproximityprompt): calls fn(prompt) on the instance at path. Returns {ok,fired:\"fireproximityprompt\",path}.",
    inputSchema: { path: z.string(), ...jobArgs },
  }, async (a: Args) => jobTool("fireproximityprompt", "fireproximityprompt", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  regTool("firetouchinterest", {
    description: "Touch two instances via the executor firetouchinterest (gate: firetouchinterest): fn(part, target, toggle) on partPath/targetPath; omitted toggle means touch-on (true). Returns {ok,fired:\"firetouchinterest\",path,partPath,targetPath,toggle}.",
    inputSchema: { partPath: z.string(), targetPath: z.string(), toggle: z.boolean().optional(), ...jobArgs },
  }, async (a: Args) => jobTool("firetouchinterest", "firetouchinterest", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  regTool("teleport_queue_write", {
    description: "Queue Luau code to run on the next teleport via queue_on_teleport (gate: queue_on_teleport scanned; loader also tries queueonteleport/syn.queue_on_teleport aliases). The code runs in the future session, not now. Returns {ok,queued:true,via,codeLength}.",
    inputSchema: { code: z.string(), ...jobArgs },
  }, async (a: Args) => jobTool("teleport_queue_write", "teleport_queue_write", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  regTool("clipboard_read", {
    description: "Read the executor clipboard via getclipboard (gate: getclipboard/setclipboard scanned). Returns {ok,text}; a missing/failing getclipboard surfaces as a typed loader error.",
    inputSchema: { ...jobArgs },
  }, async (a: Args) => jobTool("clipboard_read", "clipboard_read", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  regTool("clipboard_write", {
    description: "Write the executor clipboard via setclipboard (gate: setclipboard): sets the clipboard to text. Returns {ok,written:true,textLength}; polyfill (false,err) failures surface as typed loader errors.",
    inputSchema: { text: z.string(), ...jobArgs },
  }, async (a: Args) => jobTool("clipboard_write", "clipboard_write", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  regTool("crypt_op", {
    description: "Cryptographic transform via loader crypt_op (gate: any of crypt.encrypt/decrypt/hash/base64encode, lz4compress scanned). {op,args}: encrypt{data,key,iv?,mode?} (also returns ciphertext/iv), decrypt{data,key,iv?,mode?}, hash{data,algorithm?}, hmac{key,data,algorithm}, generatekey{}, generatebytes{size}, random{length}, base64encode{data} (inline pure-Luau fallback when no fn resolves), base64decode{data}, lz4compress{data}, lz4decompress{data,size?}. Flat {op,data,...} fields are also accepted by the loader (args win). Returns {ok,op,via,result[,second]}; unknown op is a typed loader error.",
    inputSchema: {
      op: z.string(), args: z.unknown().optional(),
      data: str, text: str, input: str, value: str, key: str, iv: str, mode: str,
      algorithm: str, algo: str, size: num, length: num, ...jobArgs,
    },
  }, async (a: Args) => jobTool("crypt_op", "crypt_op", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  regTool("getinstances", {
    description: "List all instances via the executor getinstances (gate: getinstances scanned; the loader walks DataModel descendants when the executor fn is absent/returns non-table). Paged: limit (loader default 200, clamped 1..500), offset or numeric cursor. Returns {instances/items[{name,class,className,path}],count,totalCount,limit,offset,truncated,source,totalExact[,capped,cap]} — totalCount is exact only when totalExact:true (descendant cap).",
    inputSchema: { limit: num, offset: num, cursor: z.union([z.string(), z.number()]).optional(), ...jobArgs },
  }, async (a: Args) => {
    const bad = limitInvalid("getinstances", a.limit);
    if (bad) return bad;
    return jobTool("getinstances", "getinstances", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined);
  });

  regTool("getloadedmodules", {
    description: "List loaded ModuleScripts via the executor getloadedmodules (gate: getloadedmodules scanned; loader descendant fallback filters ModuleScript). Paged like getinstances: limit (default 200, clamp 1..500), offset/cursor; returns {instances/items,count,totalCount,limit,offset,truncated,source,totalExact[,capped,cap]}.",
    inputSchema: { limit: num, offset: num, cursor: z.union([z.string(), z.number()]).optional(), ...jobArgs },
  }, async (a: Args) => {
    const bad = limitInvalid("getloadedmodules", a.limit);
    if (bad) return bad;
    return jobTool("getloadedmodules", "getloadedmodules", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined);
  });

  regTool("getrunnablescripts", {
    description: "List runnable scripts via the executor getrunnablescripts (gate: getrunnablescripts scanned; loader fallback: ModuleScripts plus LocalScripts whose Enabled is not false). Paged like getinstances: limit (default 200, clamp 1..500), offset/cursor; returns {instances/items,count,totalCount,limit,offset,truncated,source,totalExact[,capped,cap]}.",
    inputSchema: { limit: num, offset: num, cursor: z.union([z.string(), z.number()]).optional(), ...jobArgs },
  }, async (a: Args) => {
    const bad = limitInvalid("getrunnablescripts", a.limit);
    if (bad) return bad;
    return jobTool("getrunnablescripts", "getrunnablescripts", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined);
  });

  regTool("compareinstances", {
    description: "Identity-compare two instances by path via the executor compareinstances (gate: compareinstances scanned; loader falls back to cloneref identity, then plain ==). a/b are instance paths (pathA/pathB aliases accepted). Returns {ok,equal,result,a,b,source} where source is compareinstances|cloneref-identity|identity.",
    inputSchema: { a: str, b: str, pathA: str, pathB: str, ...jobArgs },
  }, async (a: Args) => jobTool("compareinstances", "compareinstances", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  regTool("identifyexecutor", {
    description: "Identify the executor via identifyexecutor/getexecutorname runtime calls (gate: identifyexecutor scanned). Returns {ok,identifyexecutor,getexecutorname,executor[,version]} filled from real runtime calls; when neither fn yields a name the loader value is ok:false with an error (surfaced in value, not fabricated).",
    inputSchema: { ...jobArgs },
  }, async (a: Args) => jobTool("identifyexecutor", "identifyexecutor", a, typeof a.timeoutMs === "number" ? a.timeoutMs : undefined));

  // --- Epic2 server-side filesystem tools over the bridge /fs VirtualFS
  // (the same sandbox backing the executor readfile/writefile polyfills;
  // per-client root when a client is targeted, legacy root otherwise).
  // Resolution: deps seam (tests) -> bridge per-client resolver (runtime
  // private, erased at compile time) -> bridge legacy vfs. ---
  function resolveFileVfs(a: Args): FileVfsLike | null {
    const isVfsLike = (v: unknown): v is FileVfsLike => v !== null && typeof v === "object"
      && typeof (v as { readfile?: unknown }).readfile === "function"
      && typeof (v as { writefile?: unknown }).writefile === "function"
      && typeof (v as { listfiles?: unknown }).listfiles === "function";
    const key = effectiveClientKey(a);
    const wantedKey = key === "default" ? null : key;
    if (typeof deps.vfsForClient === "function") {
      try { const v = deps.vfsForClient(wantedKey); if (isVfsLike(v)) return v; } catch { /* fall through */ }
    }
    if (isVfsLike(deps.vfs)) return deps.vfs;
    const bridged = bridge as unknown as { vfsForClient?: unknown; vfs?: unknown };
    if (typeof bridged.vfsForClient === "function") {
      try {
        const v = (bridged.vfsForClient as (k: string | null) => unknown).call(bridge, wantedKey);
        if (isVfsLike(v)) return v;
      } catch { /* fall through */ }
    }
    return isVfsLike(bridged.vfs) ? bridged.vfs : null;
  }
  function fileVfsErrorResult(e: unknown): ToolResult {
    const code = (e as { code?: unknown } | null)?.code;
    const msg = e instanceof Error ? e.message : String(e);
    return textResult({ ok: false, error: msg, code: typeof code === "string" && code ? code : "io" }, true);
  }
  function fileVfsOrError(tool: string, a: Args): FileVfsLike | ToolResult {
    const vfs = resolveFileVfs(a);
    if (vfs) return vfs;
    return textResult({ ok: false, error: `${tool}: no VirtualFS available on this bridge (file tools need the bridge /fs sandbox)`, code: "vfs_unavailable" }, true);
  }

  regTool("file_read", {
    description: "Read a UTF-8 text file from the executor filesystem sandbox (bridge /fs VirtualFS backing the readfile polyfill; per-client root when client is targeted, legacy root otherwise). Returns {ok,content}. Typed VFS errors pass through with their code (invalid_path/traversal/not_found/too_large/is_dir); contents capped by the VFS (10 MiB default).",
    inputSchema: { path: z.string(), client: str },
  }, async (a: Args) => {
    if (typeof a.path !== "string" || a.path.length === 0) return errResult("file_read requires path (non-empty string)", "invalid_argument");
    const vfs = fileVfsOrError("file_read", a);
    if (!("readfile" in vfs)) return vfs;
    try { return textResult({ ok: true, content: await vfs.readfile(a.path) }); }
    catch (e) { return fileVfsErrorResult(e); }
  });

  regTool("file_write", {
    description: "Write a UTF-8 text file in the executor filesystem sandbox (bridge /fs VirtualFS backing the writefile polyfill; per-client root when client is targeted, legacy root otherwise; missing parent folders are created). Returns {ok:true}. Contents capped by the VFS (10 MiB default); typed VFS errors pass through with their code.",
    inputSchema: { path: z.string(), content: z.string(), client: str },
  }, async (a: Args) => {
    if (typeof a.path !== "string" || a.path.length === 0) return errResult("file_write requires path (non-empty string)", "invalid_argument");
    if (typeof a.content !== "string") return errResult("file_write requires content (string)", "invalid_argument");
    const vfs = fileVfsOrError("file_write", a);
    if (!("readfile" in vfs)) return vfs;
    try { await vfs.writefile(a.path, a.content); return textResult({ ok: true }); }
    catch (e) { return fileVfsErrorResult(e); }
  });

  regTool("file_list", {
    description: "List files/folders recursively under a folder in the executor filesystem sandbox (bridge /fs VirtualFS backing the listfiles polyfill; default root listing; sorted POSIX relative paths, capped at the VFS list cap - 1000 default). Returns {ok,entries}; typed VFS errors pass through with their code.",
    inputSchema: { path: str, client: str },
  }, async (a: Args) => {
    if (a.path !== undefined && typeof a.path !== "string") return errResult("file_list path must be a string when given", "invalid_argument");
    const vfs = fileVfsOrError("file_list", a);
    if (!("readfile" in vfs)) return vfs;
    try { return textResult({ ok: true, entries: await vfs.listfiles(typeof a.path === "string" ? a.path : "") }); }
    catch (e) { return fileVfsErrorResult(e); }
  });

  regTool("remote_watch", {
    description: "Thin alias over the persistent WatcherEngine using type remote_activity: action start|events|stop|list. Start accepts intervalMs/client; events accepts id/watcherId (and sinceId/limit); stop accepts id/watcherId; list returns all watchers. This keeps watchers alive across tool calls (background jobs) instead of polling synchronously.",
    inputSchema: {
      action: z.enum(["start", "events", "stop", "list"]),
      id: str, watcherId: str, intervalMs: num, sinceId: num, limit: num,
      client: str, eventTypes: z.array(z.string()).optional(), filter: str,
    },
  }, async (a: Args) => {
    const action = typeof a.action === "string" ? a.action : "";
    const wid = typeof a.id === "string" && a.id.length > 0 ? a.id
      : typeof a.watcherId === "string" && a.watcherId.length > 0 ? a.watcherId : undefined;
    try {
      if (action === "start") {
        const spec: WatcherSpec = {
          type: "remote_activity",
          ...(clientOf(a) !== undefined ? { clientKey: clientOf(a) as string } : {}),
          ...(typeof a.intervalMs === "number" ? { intervalMs: a.intervalMs } : {}),
          ...(typeof a.filter === "string" && a.filter.length > 0 ? { filter: a.filter } : {}),
        } as WatcherSpec;
        const res = watcherEngine.start(spec);
        return textResult({ ok: true, action, ...res });
      }
      if (action === "events") {
        if (wid === undefined) return errResult("remote_watch events requires id or watcherId", "invalid_argument");
        const opts: { sinceId?: number; limit?: number } = {};
        if (typeof a.sinceId === "number") opts.sinceId = a.sinceId;
        if (typeof a.limit === "number") opts.limit = a.limit;
        const res = watcherEngine.events(wid, opts);
        return textResult({ ok: true, action, watcherId: wid, events: res.events, count: res.events.length, truncated: res.truncated });
      }
      if (action === "stop") {
        if (wid === undefined) return errResult("remote_watch stop requires id or watcherId", "invalid_argument");
        const stopped = watcherEngine.stop(wid);
        return textResult({ ok: true, action, watcherId: wid, stopped });
      }
      if (action === "list") {
        const watchers = watcherEngine.list();
        return textResult({ ok: true, action, watchers, count: watchers.length });
      }
      return errResult("remote_watch requires action start|events|stop|list", "invalid_argument");
    } catch (e) { return codedErrorResult(e); }
  });

  regTool("job_poll", {
    description: "Poll an async job (alias of job_status with the friendlier id/jobId + wait naming). wait:true long-polls via registry.waitFor bounded by timeoutMs (clamped 250..30000, default 15000). Unknown jobs fail typed with code not_found.",
    inputSchema: { jobId: str, id: str, wait: z.boolean().optional(), timeoutMs: num },
  }, async (a: Args) => {
    const jobId = typeof a.jobId === "string" && a.jobId.length > 0 ? a.jobId
      : typeof a.id === "string" && a.id.length > 0 ? a.id : undefined;
    if (jobId === undefined) return errResult("job_poll requires jobId (or id)", "invalid_argument");
    try {
      let rec: JobRecord | null;
      if (a.wait === true) {
        const bound = typeof a.timeoutMs === "number" && Number.isFinite(a.timeoutMs)
          ? Math.min(30_000, Math.max(250, Math.floor(a.timeoutMs))) : 15_000;
        if (typeof jobRegistry.waitFor === "function") {
          try {
            rec = await jobRegistry.waitFor(jobId, bound);
          } catch (e) {
            const code = (e as { code?: unknown } | null)?.code;
            if (code === "not_found") return textResult({ ok: false, error: `unknown job "${jobId}"`, code: "not_found", jobId }, true);
            throw e;
          }
        } else rec = jobRegistry.status(jobId);
      } else rec = jobRegistry.status(jobId);
      if (rec === null) return textResult({ ok: false, error: `unknown job "${jobId}"`, code: "not_found", jobId }, true);
      return textResult({ ok: true, ...rec });
    } catch (e) { return codedErrorResult(e); }
  });

  return handles;
}

function stripTimeout(a: Args): Args { const { timeoutMs: _t, client: _c, ...rest } = a; return rest; }

/** MB-13: uniform limit policy for tools whose page size is user-supplied:
 * negatives and zero (and non-finite values) are typed invalid_argument
 * BEFORE any dispatch; omit the arg for the tool default. Never silently
 * clamps a caller-supplied 0/negative to 1 or to the default. */
function limitInvalid(tool: string, raw: unknown, name = "limit"): ToolResult | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return errResult(`${tool}: ${name} must be a finite number >= 1 (omit for the default page)`, "invalid_argument");
  }
  if (raw < 1) {
    return errResult(`${tool}: ${name} must be >= 1 (got ${String(raw)}); 0/negative limits are rejected — omit ${name} for the default page`, "invalid_argument");
  }
  return null;
}

/** MB-06/MB-07: additive top-level echoes of the tree bounds the loader
 * reports it actually applied (effectiveDepth / maxChildren / maxNodes /
 * truncated / nodeCount / effectiveRoot), so a caller is never fooled about
 * the bounds. Missing fields are omitted (older loader). */
function treeEcho(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const rec = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const effDepth = typeof rec.effectiveDepth === "number" ? rec.effectiveDepth : typeof rec.maxDepth === "number" ? rec.maxDepth : undefined;
  if (effDepth !== undefined) out.effectiveDepth = effDepth;
  const effMaxChildren = typeof rec.effectiveMaxChildren === "number" ? rec.effectiveMaxChildren : typeof rec.maxChildren === "number" ? rec.maxChildren : undefined;
  if (effMaxChildren !== undefined) out.effectiveMaxChildren = effMaxChildren;
  const effMaxNodes = typeof rec.effectiveMaxNodes === "number" ? rec.effectiveMaxNodes : typeof rec.maxNodes === "number" ? rec.maxNodes : undefined;
  if (effMaxNodes !== undefined) out.effectiveMaxNodes = effMaxNodes;
  if (typeof rec.truncated === "boolean") out.truncated = rec.truncated;
  if (typeof rec.nodeCount === "number") out.nodeCount = rec.nodeCount;
  if (typeof rec.effectiveRoot === "string") out.effectiveRoot = rec.effectiveRoot;
  return out;
}
function pick(a: Args, keys: string[]): string | undefined {
  for (const k of keys) if (typeof a[k] === "string" && a[k]) return a[k] as string;
  return undefined;
}

/** Structured list projection used by remote_list/network_list/script_list.
 * Pure (no I/O), never silently discards totals: `totalCount` is always the
 * loader-reported total and `truncated` is true whenever output was capped
 * (by the loader or by maxChars). Projection args stay tools-side only.
 *
 * maxChars truncates on an ITEM BOUNDARY (value stays a valid JSON
 * array of whole items, or a marker object for summaryOnly) instead of
 * cutting mid-token; truncated is set whenever items were dropped.
 * requested `fields` that exist on no item are returned as
 * `unknownFields` so callers (unwrapListResult) disclose them. */
export function applyListProjection(
  input: { items: unknown[]; total?: number; truncated?: boolean },
  opts: { arrayKey?: string; fields?: string[]; summaryOnly?: boolean; maxChars?: number } = {},
): { value: unknown; totalCount: number; truncated: boolean; unknownFields?: string[] } {
  const items = Array.isArray(input.items) ? input.items : [];
  const total = typeof input.total === "number" ? input.total : items.length;
  let truncated = input.truncated === true;
  let value: unknown = items;
  let unknownFields: string[] | undefined;
  if (opts.summaryOnly === true) {
    value = { count: items.length, totalCount: total };
  } else if (Array.isArray(opts.fields) && opts.fields.length > 0) {
    const fields = opts.fields;
    const seen = new Set<string>();
    value = items.map((it) => {
      if (it === null || typeof it !== "object" || Array.isArray(it)) return it;
      const rec = it as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const f of fields) if (f in rec) { out[f] = rec[f]; seen.add(f); }
      return out;
    });
    // Unknown only when at least one item is an object we could inspect.
    const hasObjectItem = items.some((it) => it !== null && typeof it === "object" && !Array.isArray(it));
    if (hasObjectItem) {
      const missed = fields.filter((f) => !seen.has(f));
      if (missed.length > 0) unknownFields = missed;
    }
  }
  if (typeof opts.maxChars === "number" && Number.isFinite(opts.maxChars) && opts.maxChars > 0) {
    const limit = Math.max(2, Math.floor(opts.maxChars));
    const full = JSON.stringify(value) ?? "[]";
    if (full.length > limit) {
      truncated = true;
      if (Array.isArray(value)) {
        // Keep the longest prefix of WHOLE items whose JSON fits the budget.
        let kept: unknown[] = [];
        for (const item of value) {
          const candidate = [...kept, item];
          if ((JSON.stringify(candidate) ?? "[]").length > limit) break;
          kept = candidate;
        }
        value = kept;
      } else {
        // Object (summaryOnly): never emit a mid-token string; mark inside
        // value when the marker fits, else fall back to an empty JSON array.
        const marker = { truncated: true };
        value = (JSON.stringify(marker) ?? "").length <= limit ? marker : [];
      }
    }
  }
  return { value, totalCount: total, truncated, ...(unknownFields !== undefined ? { unknownFields } : {}) };
}

function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(row[j - 1] + 1, prev[j] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length];
}

/** Near-match path hints for a failed script_decompile, resolved from a
 * script_list job. Prefix/substring matches first, then small edit distance. */
export function nearMatchHints(target: string, candidates: string[]): string[] {
  const t = (target ?? "").toLowerCase();
  const out: string[] = [];
  for (const c of candidates) {
    if (typeof c !== "string" || c.length === 0) continue;
    const cl = c.toLowerCase();
    if (cl === t) continue;
    if (cl.includes(t) || t.includes(cl) || editDistance(cl, t) <= 3) out.push(c);
  }
  return out.slice(0, 8);
}

/** Coarse, honest category for a decompile failure message (never fabricates
 * a cause; callers surface the raw error alongside the category). */
export function decompileErrorCategory(message: string): "not_found" | "timeout" | "decompile_failed" {
  const m = (message ?? "").toLowerCase();
  if (m.includes("not found") || m.includes("no such") || m.includes("does not exist") || m.includes("cannot find")) return "not_found";
  if (m.includes("timed out") || m.includes("timeout")) return "timeout";
  return "decompile_failed";
}
