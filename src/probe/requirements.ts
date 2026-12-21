// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Tool requirements registry for every MCP tool (pure data + logic, no I/O).
 *
 * Source of truth for capability requirements is REQUIRED in src/tools.ts,
 * mirrored verbatim as REQUIRED_FOR_TOOL in src/capabilities.ts (the 8 gated
 * tools). probe names use probe ids
 * (src/probe/probes.ts was absent when this registry was written; align to
 * its gates[] naming when that lands if the ids differ).
 *
 * Startup semantics ( startupDesign, verified against
 * src/tools.ts): pessimistic pre-connect listing = 37 always-listed tools +
 * 8 capability-gated tools on win32. The 8 gated tools are the client-job
 * tools carrying capabilities/probes below; the other client-job tools carry
 * `alwaysListed: true` so they stay listed as the discoverable next step
 * (executor_capabilities is the scan trigger) and their call-time gate()
 * still produces the actionable no-scan/no-client error. Host tools are
 * listed on win32 only. This context is the authoritative client's view
 * (see research authoritative-client semantics): callers pass that client's
 * platform/present/probe results; availability never unions other clients.
 *
 * Probe semantics (default, non-strict mode in research): a probe that
 * failed disables the tool even when presence passes. A skipped or
 * not-run (behavioral) probe does NOT disable: the tool is enabled by
 * presence and the result carries the note "behavioral probe not run".
 * Presence-tier probes (hooks/input/VIM) follow the same rule here for
 * uniformity; a recorded "fail" is explicit negative evidence, unlike
 * absence of a run.
 *
 * Polyfill semantics: a capability group is satisfied natively when any
 * alternative is present in ctx.present (case-insensitive, values
 * "nil"/"undefined"/"" count absent, mirroring gate() in src/tools.ts).
 * When req.polyfillOk is true, a group alternative also satisfies the
 * group if ctx.polyfillAvailable(name) returns true (callers back this
 * with src/host/polyfillCatalog.ts tier A/B availability). Only click sets
 * polyfillOk among gated tools: its mouse* alternatives are tier C
 * standard-api polyfills. decompile/getscriptbytecode (tier D) and the
 * hook APIs (tier D, native-hook-required) can never be polyfill-satisfied;
 * setclipboard is tier B available via the bridge /clipboard route, but a
 * clipboard write is not a capture, so screenshot never routes via it.
 *
 * Scan-derived semantics (fix18): ctx.scanReport may carry the NEW
 * 121-name scan independently of ctx.present. Presence in that scan
 * satisfies a group natively, and — only when scanReport is explicitly
 * supplied and req.polyfillOk is true — polyfillCatalog availabilityFor()
 * classifying an alternative as "polyfill"/"bridge" (or "native") also
 * satisfies it. Without scanReport, the legacy ctx.present +
 * ctx.polyfillAvailable rules above are unchanged. Probe-fail (and
 * required-probe-pass) overrides still win over scan presence.
 *
 * Screenshot routing: `screenshot` is server-side (always listed).
 * At call time the handler is executor-first: a scan showing a real
 * in-client capture API (screenshot/takescreenshot/takesscreenshot)
 * selects the executor job; otherwise (including no scan, no client,
 * or setclipboard-only — a clipboard write is not a capture and never
 * selects the executor path) it falls back to host-window capture on
 * win32. host_screenshot (kind "host") shares that host path.
 *
 * Structured codes: every evaluation also returns additive `codes` —
 * [{code, capability?, detail}] with code in missing_capability /
 * probe_failed / no_client / platform / polyfill_available — alongside
 * the legacy human `reasons` strings (kept verbatim for compatibility).
 */

import { availabilityFor } from "../host/polyfillCatalog.js";
import { tierForTool, type ConfirmationTier } from "../security/confirmation.js";

export type ToolRequirementKind = "server-side" | "host" | "web" | "client-job" | "meta";

export type RequirementCode =
  | "missing_capability"
  | "probe_failed"
  | "no_client"
  | "platform"
  | "polyfill_available";

export interface RequirementReasonCode {
  code: RequirementCode;
  capability?: string;
  detail: string;
}

export interface ToolRequirement {
  tool: string;
  kind: ToolRequirementKind;
  platform?: "win32" | "any";
  /**
   * Capability requirements as any-of groups: AND across groups, OR within
   * a group. Canonical names verbatim from REQUIRED_FOR_TOOL. For runtime
   * tolerance evaluateTool also accepts a flat string[] (one any-of group).
   */
  capabilities?: string[][];
  /** True when a tier A/B (or C standard-api) polyfill may satisfy a group. */
  polyfillOk?: boolean;
  /** Probe ids (research/auto-tools.json) that must not have failed. */
  probes?: string[];
  /**
   * Probe ids that must have explicitly PASSED (skipped/not-run/fail all
   * disable). Stricter than `probes`; screenshot routing does not use it
   * (server-side handler choice instead). Dead path: no entry sets it;
   * retained so evaluateTool's stricter branch stays available.
   */
  requireProbePass?: string[];
  /**
   * Ungated client-job tools stay listed at all times (research: 37
   * always-listed). Only meaningful for kind "client-job" with no
   * capabilities/probes; gated tools must leave this unset/false.
   */
  alwaysListed?: boolean;
  /**
   * Additive safety classification (read-only | mutating | destructive) used
   * by the tools.ts confirmation/audit layer; filled from
   * src/security/confirmation.ts tierForTool below.
   */
  tier?: ConfirmationTier;
}

export interface EvaluateToolContext {
  platform: string;
  clientPresent: boolean;
  /** Authoritative client's present map (name -> typeof), or null if unscanned. */
  present?: Record<string, string> | null;
  /**
   * NEW 121-name scan report, either a flat present map or
   * { present: {...} }. When supplied, its presence satisfies capability
   * groups natively and (with polyfillOk) its polyfillCatalog
   * availabilityFor() polyfill/bridge classifications satisfy them too.
   */
  scanReport?: Record<string, string> | { present: Record<string, string> } | null;
  probeResults?: Record<string, "pass" | "fail" | "skipped"> | null;
  polyfillAvailable?: (name: string) => boolean;
}

export interface ToolEvaluation {
  enabled: boolean;
  reasons: string[];
  /** Additive structured explanation; `reasons` strings remain canonical. */
  codes: RequirementReasonCode[];
}

const HOOKS: string[][] = [["hookmetamethod", "hookfunction"]];
const INPUT_PROBES = ["probe.input_wrappers_presence", "probe.virtualinputmanager_service"];

/** 64 tools from src/tools.ts + 2 meta + 15 fix18 wiring tools + instance_undo/host_close_roblox/world_to_screen/tool_search (85) + 10 FIX-8 wiring tools (remote_fire, watch tools, job tools, scripts_search_corpus, saveinstance_retrieve) = 95 + 17 round2 tools (remote_schema, game_dump, autoexec_install, screenshot_diff, profile_prune, fpscap/thread/actors/metatable/hidden/signal/teleport-queue/provenance/status-pill loader jobs) = 112 + bytecode_disasm (DECOMPILE) = 113 + 4 round3 tools (roblox_charts, asset_info, executor_compat, host_video_capture) = 117 + client_alias (server-side) = 118 + executor_compile/reference_graph/game_brief = 121 + flow_recorder/bookmark/api_lookup = 124 + ui_text/dead_remotes = 126 + remote_template/heap_strings/registry_find = 129 total + 10 FIX-15 wiring tools = 139 total + saveinstance_bytecode_extract (server-side) = 140 total + 19 ai-assistance tools (screen_to_world server-side; module_dump/modules_list/gui_buttons/nil_instances/gethui_tree typed over existing loader handlers; mouse_move/mouse_button input; players_snapshot/workspace_raycast introspection; function_info/function_constants/function_protos closure inspection; genv_get/genv_set getgenv access; script_session_start/stop/list session runner; hook_inventory) = 159 total + 18 Epic2 tools (http_request client-job; file_read/file_write/file_list server-side host VFS; firesignal/fireclickdetector/fireproximityprompt/firetouchinterest/replicatesignal client-job; teleport_queue_write client-job; clipboard_write/clipboard_read client-job; crypt_op client-job; getinstances/getloadedmodules/getrunnablescripts client-job; compareinstances/identifyexecutor client-job) = 177 total. */
export const TOOL_REQUIREMENTS: Record<string, ToolRequirement> = {
  // --- Meta / status (always listed, exempt from every gate) ---
  executor_selftest: { tool: "executor_selftest", kind: "meta" },
  executor_tools_status: { tool: "executor_tools_status", kind: "meta" },

  // --- Server-side (host process only; no client, no platform gate) ---
  executor_status: { tool: "executor_status", kind: "server-side" },
  client_select: { tool: "client_select", kind: "server-side" },
  client_alias: { tool: "client_alias", kind: "server-side" },
  snapshot_diff: { tool: "snapshot_diff", kind: "server-side" },
  game_notes_save: { tool: "game_notes_save", kind: "server-side" },
  game_notes_get: { tool: "game_notes_get", kind: "server-side" },
  game_notes_search: { tool: "game_notes_search", kind: "server-side" },
  script_library_save: { tool: "script_library_save", kind: "server-side" },
  script_library_list: { tool: "script_library_list", kind: "server-side" },
  // Explorer report is server-side (always listed): payload-only mode works
  // with no client at all; the optional live-fetch path (class_histogram /
  // instance_tree jobs) errors clearly when no client is connected.
  game_explorer_report: { tool: "game_explorer_report", kind: "server-side" },
  // Presentation report is server-side (always listed): payload-only v1
  // renders a stored GameProfile; no live fetch job exists for it.
  game_profile_report: { tool: "game_profile_report", kind: "server-side" },
  // DISCOVER profile tool is server-side (always listed): get/ingest/search/
  // diff run against the host GameProfileStore only, never the client.
  game_profile: { tool: "game_profile", kind: "server-side" },
  // COVERAGE tools: shadow query is server-side only (RemoteShadowStore);
  // coverage_report is server-side too (works payload-only from the last
  // capability scan; with no scan it returns the research-verdict report).
  remote_shadow_query: { tool: "remote_shadow_query", kind: "server-side" },
  // remote_template is server-side over RemoteShadowStore traffic (always listed).
  remote_template: { tool: "remote_template", kind: "server-side" },
  coverage_report: { tool: "coverage_report", kind: "server-side" },
  // Phase-1 wiring tools: reference_graph + game_brief are server-side
  // (always listed); executor_compile is client-gated below.
  reference_graph: { tool: "reference_graph", kind: "server-side" },
  game_brief: { tool: "game_brief", kind: "server-side" },
  dead_remotes: { tool: "dead_remotes", kind: "server-side" },

  // --- Web (public Roblox API; needs no client and no platform) ---
  roblox_place_info: { tool: "roblox_place_info", kind: "web" },
  roblox_servers: { tool: "roblox_servers", kind: "web" },
  roblox_search_games: { tool: "roblox_search_games", kind: "web" },
  roblox_server_pick: { tool: "roblox_server_pick", kind: "web" },
  // Round3 web/server tools: charts + asset info are unauthenticated web
  // calls (server-side, always listed); executor_compat is pure local data.
  roblox_charts: { tool: "roblox_charts", kind: "web" },
  asset_info: { tool: "asset_info", kind: "web" },
  executor_compat: { tool: "executor_compat", kind: "server-side" },

  // --- Host (win32 only; roblox_join_server builds a deeplink but its
  // launch step is a host shell launch, hence kind "host") ---
  host_list_roblox: { tool: "host_list_roblox", kind: "host", platform: "win32" },
  host_focus_roblox: { tool: "host_focus_roblox", kind: "host", platform: "win32" },
  host_restart_roblox: { tool: "host_restart_roblox", kind: "host", platform: "win32" },
  host_launch_uri: { tool: "host_launch_uri", kind: "host", platform: "win32" },
  host_screenshot: { tool: "host_screenshot", kind: "host", platform: "win32" },
  host_click: { tool: "host_click", kind: "host", platform: "win32" },
  host_key: { tool: "host_key", kind: "host", platform: "win32" },
  host_type: { tool: "host_type", kind: "host", platform: "win32" },
  roblox_join_server: { tool: "roblox_join_server", kind: "host", platform: "win32" },
  host_video_capture: { tool: "host_video_capture", kind: "host", platform: "win32" },

  // Executor-first screenshot: listed always (server-side); the handler
  // routes to the executor job only when the scan shows a real capture
  // API (screenshot/takescreenshot/takesscreenshot — setclipboard alone
  // never selects it), else to host-window capture. Executor-present-
  // but-job-fails errors surface as-is (no silent fallback).
  screenshot: { tool: "screenshot", kind: "server-side" },

  // --- Client-job, capability-gated (the remaining REQUIRED tools) ---
  script_decompile: {
    tool: "script_decompile", kind: "client-job",
    capabilities: [["decompile", "getscriptbytecode"]],
    probes: ["probe.script_enumeration", "probe.decompile_first_script"],
  },
  remote_spy_start: {
    tool: "remote_spy_start", kind: "client-job",
    capabilities: HOOKS, probes: ["probe.hooks_presence"],
  },
  remote_spy_stop: {
    tool: "remote_spy_stop", kind: "client-job",
    capabilities: HOOKS, probes: ["probe.hooks_presence"],
  },
  remote_events: {
    tool: "remote_events", kind: "client-job",
    capabilities: HOOKS, probes: ["probe.hooks_presence"],
  },
  click: {
    tool: "click", kind: "client-job",
    capabilities: [["VirtualInputManager", "keypress", "mouse1press", "mouse1click", "mousemoveabs", "sendevent"]],
    polyfillOk: true, probes: INPUT_PROBES,
  },
  key_press: {
    tool: "key_press", kind: "client-job",
    capabilities: [["VirtualInputManager", "keypress", "keyclick", "sendevent"]],
    probes: INPUT_PROBES,
  },
  type_text: {
    tool: "type_text", kind: "client-job",
    capabilities: [["VirtualInputManager", "keypress", "keyclick", "sendevent"]],
    probes: INPUT_PROBES,
  },

  // --- Client-job, ungated (always listed per startupDesign; call-time
  // gate()/routing still errors actionably with no client/scan) ---
  executor_capabilities: { tool: "executor_capabilities", kind: "client-job", alwaysListed: true },
  executor_execute: { tool: "executor_execute", kind: "client-job", alwaysListed: true },
  // Compile runs no code, but the loader compile job is loadstring-gated
  // (soft verdict), so listing is gated on loadstring presence like the
  // other capability-gated client jobs (same kind as executor_execute).
  executor_compile: {
    tool: "executor_compile", kind: "client-job",
    capabilities: [["loadstring"]],
  },
  instance_tree: { tool: "instance_tree", kind: "client-job", alwaysListed: true },
  instance_search: { tool: "instance_search", kind: "client-job", alwaysListed: true },
  remote_list: { tool: "remote_list", kind: "client-job", alwaysListed: true },
  script_list: { tool: "script_list", kind: "client-job", alwaysListed: true },
  script_search: { tool: "script_search", kind: "client-job", alwaysListed: true },
  console_read: { tool: "console_read", kind: "client-job", alwaysListed: true },
  console_clear: { tool: "console_clear", kind: "client-job", alwaysListed: true },
  snapshot_take: { tool: "snapshot_take", kind: "client-job", alwaysListed: true },
  wait_for: { tool: "wait_for", kind: "client-job", alwaysListed: true },
  game_info: { tool: "game_info", kind: "client-job", alwaysListed: true },
  teleport_to_place: { tool: "teleport_to_place", kind: "client-job", alwaysListed: true },
  server_hop: { tool: "server_hop", kind: "client-job", alwaysListed: true },
  remote_spy_poll: { tool: "remote_spy_poll", kind: "client-job", alwaysListed: true },
  script_library_run: { tool: "script_library_run", kind: "client-job", alwaysListed: true },
  // --- Explorer client jobs (gated only on client connection; no hard
  // capability/probe requirements — instance_properties' ReflectionService
  // probe is optional at runtime in the loader, never a listing gate) ---
  instance_properties: { tool: "instance_properties", kind: "client-job" },
  instance_find: { tool: "instance_find", kind: "client-job" },
  class_histogram: { tool: "class_histogram", kind: "client-job" },
  services_inventory: { tool: "services_inventory", kind: "client-job" },
  // --- Presentation client jobs (tree render / remote inventory: gated
  // only on client connection; beautify/outline additionally need the
  // decompile capability + probes, exactly like script_decompile) ---
  game_tree_render: { tool: "game_tree_render", kind: "client-job" },
  remote_inventory: { tool: "remote_inventory", kind: "client-job" },
  script_beautify: {
    tool: "script_beautify", kind: "client-job",
    capabilities: [["decompile", "getscriptbytecode"]],
    probes: ["probe.script_enumeration", "probe.decompile_first_script"],
  },
  script_outline: {
    tool: "script_outline", kind: "client-job",
    capabilities: [["decompile", "getscriptbytecode"]],
    probes: ["probe.script_enumeration", "probe.decompile_first_script"],
  },
  // --- DISCOVER client jobs: analyze decompiled source server-side
  // (source arg bypasses the client at call time, but listing stays gated
  // like script_decompile); bytecode constants need getscriptbytecode
  // specifically (the loader script_bytecode job requires it). ---
  script_analyze: {
    tool: "script_analyze", kind: "client-job",
    capabilities: [["decompile", "getscriptbytecode"]],
    probes: ["probe.script_enumeration", "probe.decompile_first_script"],
  },
  bytecode_constants: {
    tool: "bytecode_constants", kind: "client-job",
    capabilities: [["getscriptbytecode"]],
    probes: ["probe.script_enumeration", "probe.decompile_first_script"],
  },
  // DECOMPILE disasm: same getscriptbytecode need as bytecode_constants (the
  // loader script_bytecode job requires it). No dedicated bytecode typeof
  // probe exists in probes.ts; probe.decompile_quality is decompile()-only
  // and must NOT gate this (bytecode fetch works without decompile()).
  bytecode_disasm: {
    tool: "bytecode_disasm", kind: "client-job",
    capabilities: [["getscriptbytecode"]],
    probes: ["probe.script_enumeration", "probe.decompile_first_script"],
  },
  // --- COVERAGE client jobs: hook-free shadow taps (standard OnClientEvent,
  // no executor capability needed) and bulk harvest (per-script loader job
  // failures are collected by harvestScripts; the loader itself errors when
  // decompile/getscriptbytecode are absent). Connection-gated only, like the
  // explorer/presentation client jobs above. ---
  remote_shadow_start: { tool: "remote_shadow_start", kind: "client-job" },
  remote_shadow_stop: { tool: "remote_shadow_stop", kind: "client-job" },
  remote_shadow_events: { tool: "remote_shadow_events", kind: "client-job" },
  scripts_harvest: { tool: "scripts_harvest", kind: "client-job" },

  // --- fix18 wiring tools (names/capabilities/probes are authoritative here;
  // the tools layer only registers handlers against these entries).
  // Drawing.new is tier D (never polyfill-satisfied); ws_* connect is
  // tier B bridge (catalog currently gated, so availabilityFor will not
  // satisfy it until a relay handler exists — polyfillOk reserves that
  // path). instance_* property/create/destroy are pure-Luau client jobs
  // (connection-gated only, like instance_properties above). ---
  drawing_create: {
    tool: "drawing_create", kind: "client-job",
    capabilities: [["Drawing.new"]], probes: ["probe.drawing_new_temp"],
  },
  drawing_update: {
    tool: "drawing_update", kind: "client-job",
    capabilities: [["Drawing.new"]], probes: ["probe.drawing_new_temp"],
  },
  drawing_remove: {
    tool: "drawing_remove", kind: "client-job",
    capabilities: [["Drawing.new"]], probes: ["probe.drawing_new_temp"],
  },
  drawing_list: {
    tool: "drawing_list", kind: "client-job",
    capabilities: [["Drawing.new"]], probes: ["probe.drawing_new_temp"],
  },
  ws_connect: {
    tool: "ws_connect", kind: "client-job",
    capabilities: [["WebSocket.connect", "WebSocket.new"]],
    polyfillOk: true, probes: ["probe.websocket_connect_typeof"],
  },
  ws_send: {
    tool: "ws_send", kind: "client-job",
    capabilities: [["WebSocket.connect", "WebSocket.new"]],
    polyfillOk: true, probes: ["probe.websocket_connect_typeof"],
  },
  ws_poll: {
    tool: "ws_poll", kind: "client-job",
    capabilities: [["WebSocket.connect", "WebSocket.new"]],
    polyfillOk: true, probes: ["probe.websocket_connect_typeof"],
  },
  ws_close: {
    tool: "ws_close", kind: "client-job",
    capabilities: [["WebSocket.connect", "WebSocket.new"]],
    polyfillOk: true, probes: ["probe.websocket_connect_typeof"],
  },
  getconnections: {
    tool: "getconnections", kind: "client-job",
    capabilities: [["getconnections"]], probes: ["probe.getconnections_typeof"],
  },
  search_gc: {
    tool: "search_gc", kind: "client-job",
    capabilities: [["getgc", "filtergc"]], probes: ["probe.getgc_typeof"],
  },
  heap_strings: {
    tool: "heap_strings", kind: "client-job",
    capabilities: [["getgc"]], probes: ["probe.getgc_typeof"],
  },
  registry_find: {
    tool: "registry_find", kind: "client-job",
    capabilities: [["getreg", "debug.getregistry"]], probes: [],
  },
  // D11: saveinstance_export is ungated. The built-in serializer is pure Luau
  // (no executor capability required); executor fallback is detected at
  // call time from the cached scan (`present.saveinstance`), not listing.
  saveinstance_export: {
    tool: "saveinstance_export", kind: "client-job", alwaysListed: true,
  },
  telemetry: {
    tool: "telemetry", kind: "client-job",
    capabilities: [["getfps", "getping", "gcinfo", "getmemoryusage"]],
    probes: ["probe.telemetry_sources"],
  },
  instance_set_properties: { tool: "instance_set_properties", kind: "client-job" },
  instance_create: { tool: "instance_create", kind: "client-job" },
  instance_destroy: { tool: "instance_destroy", kind: "client-job" },
  instance_undo: { tool: "instance_undo", kind: "client-job" },
  host_close_roblox: { tool: "host_close_roblox", kind: "host", platform: "win32" },
  world_to_screen: { tool: "world_to_screen", kind: "server-side" },
  // screen_to_world is the pure inverse projection (screenToWorldRay); like
  // world_to_screen it runs server-side over a serialized camera (explicit arg
  // or game_info fallback), so it is always listed.
  screen_to_world: { tool: "screen_to_world", kind: "server-side" },
  tool_search: { tool: "tool_search", kind: "meta" },

  // --- FIX-8 wiring: remote_fire is a pure-Luau loader job (FireServer/
  // InvokeServer on a resolved RemoteEvent/RemoteFunction; no executor
  // capability needed, connection-gated like instance_properties), so it is a
  // client-job hidden pre-connect. Watcher tools drive the server-side
  // WatcherEngine (kind server-side, listed pre-connect like job_*): the
  // engine polls loader jobs underneath, and watch_start errors clearly with
  // no_client when nothing is connected; later poll failures surface as
  // watcher error events. Async job registry, corpus search, and saveinstance
  // retrieval are server-side too. ---
  remote_fire: { tool: "remote_fire", kind: "client-job" },
  watch_start: { tool: "watch_start", kind: "server-side" },
  watch_stop: { tool: "watch_stop", kind: "server-side" },
  watch_events: { tool: "watch_events", kind: "server-side" },
  watch_list: { tool: "watch_list", kind: "server-side" },
  job_start: { tool: "job_start", kind: "server-side" },
  job_status: { tool: "job_status", kind: "server-side" },
  job_cancel: { tool: "job_cancel", kind: "server-side" },
  scripts_search_corpus: { tool: "scripts_search_corpus", kind: "server-side" },
  saveinstance_retrieve: { tool: "saveinstance_retrieve", kind: "server-side" },
  // Host-only .rbxl bytecode extraction (A3 §3.4): server-side => always
  // listed, no capabilities/probes/platform gate, no client needed.
  saveinstance_bytecode_extract: { tool: "saveinstance_bytecode_extract", kind: "server-side" },

  // --- Round2 wiring tools. Capability names align EXACTLY with the
  // loader ROUND2 handlers' gated names (roblox/loader.lua round2GatedFn /
  // round2OptionalFn); former *_typeof probe ids have no runner probe and
  // are omitted, so those entries are capability-gated and probeless.
  // remote_schema/screenshot_diff/profile_prune are server-side (listed
  // pre-connect); autoexec_install is win32-host (listed on win32);
  // game_dump is a client-job composite (hidden pre-connect, degrades to
  // payload-only fields with caveats); signal_extras reads pure-Luau signal
  // resolution with OPTIONAL executor extras (handler reports skipped
  // reasons), so it carries no capability gate; status_pill is pure Luau
  // (PlayerGui ScreenGui) and likewise carries no capability gate. ---
  remote_schema: { tool: "remote_schema", kind: "server-side" },
  screenshot_diff: { tool: "screenshot_diff", kind: "server-side" },
  profile_prune: { tool: "profile_prune", kind: "server-side" },
  autoexec_install: { tool: "autoexec_install", kind: "host", platform: "win32" },
  game_dump: { tool: "game_dump", kind: "client-job" },
  fpscap_get: {
    tool: "fpscap_get", kind: "client-job",
    capabilities: [["getfpscap"]],
  },
  fpscap_set: {
    tool: "fpscap_set", kind: "client-job",
    capabilities: [["setfpscap"]],
  },
  thread_identity_get: {
    tool: "thread_identity_get", kind: "client-job",
    capabilities: [["getthreadidentity"]],
  },
  thread_identity_set: {
    tool: "thread_identity_set", kind: "client-job",
    capabilities: [["setthreadidentity"]],
  },
  actors_list: {
    tool: "actors_list", kind: "client-job",
    capabilities: [["getactors"]],
  },
  metatable_inspect: {
    tool: "metatable_inspect", kind: "client-job",
    capabilities: [["getrawmetatable"]],
  },
  hidden_props: {
    tool: "hidden_props", kind: "client-job",
    capabilities: [["gethiddenproperty"]],
  },
  signal_extras: { tool: "signal_extras", kind: "client-job" },
  teleport_queue_read: {
    tool: "teleport_queue_read", kind: "client-job",
    // Any-of semantics (validated, Tier-A): getteleportqueue is the
    // native getter; queue_on_teleport alone only enables the loader's
    // shadow mirror (entries queued since loader load, and only when the
    // loader could wrap the writer at load). Listing-enabled via the
    // second alternative therefore does NOT prove a native getter exists
    // or that pre-load queue entries are visible — the handler reports
    // source ("native"|"shadow"), shadowWrapped and a caveat per call.
    // Probeless (no runner probe in probes.ts): enabled by presence like
    // the other round2 capability-gated tools whose *_typeof ids were
    // removed, never as a probe pass.
    capabilities: [["getteleportqueue", "queue_on_teleport"]],
  },
  teleport_queue_clear: {
    tool: "teleport_queue_clear", kind: "client-job",
    capabilities: [["clearteleportqueue", "clear_teleport_queue"]],
  },
  script_provenance: {
    tool: "script_provenance", kind: "client-job",
    capabilities: [["getcallingscript", "getscriptfromthread"]],
  },
  status_pill: { tool: "status_pill", kind: "client-job" },
  // --- Flow recorder / bookmarks / API lookup: flow_recorder + bookmark are
  // ungated client-jobs mirroring status_pill exactly (no capabilities/probes/
  // alwaysListed; hidden pre-connect, loader soft-fails at call time);
  // api_lookup is pure server-side catalog data (always listed). ---
  flow_recorder: { tool: "flow_recorder", kind: "client-job" },
  bookmark: { tool: "bookmark", kind: "client-job" },
  // ui_text is an ungated client-job mirroring status_pill exactly (no
  // capabilities/probes/alwaysListed; hidden pre-connect).
  ui_text: { tool: "ui_text", kind: "client-job" },
  api_lookup: { tool: "api_lookup", kind: "server-side" },

  // --- FIX-15 wiring (15 reported friction issues). bridge_attach /
  // wait_for_client / remote_watch / job_poll are server-side: they read bridge
  // attachment state, wait on client sessions, drive the persistent WatcherEngine,
  // or poll the async job registry. The six loader-backed tools are
  // connection-gated client jobs; the four capability-gated ones mirror the
  // REQUIRED entries in src/tools.ts verbatim (script_grep needs bytecode
  // constants, registry_table needs getreg, connections_of needs
  // getconnections, upvalues needs getupvalues OR debug.getupvalues (the loader
  // resolves both; Frost has only the debug.* form). No new probe ids are
  // invented:
  // capabilities are checked against the capability scan, and where no
  // dedicated behavioral probe exists the probe list is intentionally empty. ---
  bridge_attach: { tool: "bridge_attach", kind: "server-side" },
  wait_for_client: { tool: "wait_for_client", kind: "server-side" },
  remote_watch: { tool: "remote_watch", kind: "server-side" },
  job_poll: { tool: "job_poll", kind: "server-side" },
  network_list: { tool: "network_list", kind: "client-job" },
  network_fire: { tool: "network_fire", kind: "client-job" },
  script_grep: {
    tool: "script_grep", kind: "client-job",
    capabilities: [["getscriptbytecode"]], probes: [],
  },
  registry_table: {
    tool: "registry_table", kind: "client-job",
    capabilities: [["getreg"]], probes: [],
  },
  connections_of: {
    tool: "connections_of", kind: "client-job",
    capabilities: [["getconnections"]], probes: ["probe.getconnections_typeof"],
  },
  upvalues: {
    tool: "upvalues", kind: "client-job",
    capabilities: [["getupvalues", "debug.getupvalues"]], probes: [],
  },

  // --- ai-assistance tools (Waves 1-3 of the ai-assistance plan). Typed
  // wrappers over EXISTING loader handlers mirror the handler's own internal
  // capability gate verbatim: module_dump/modules_list/gui_buttons only need
  // the DataModel (alwaysListed like instance_tree); gethui_tree defaults to
  // the executor gethui container so it carries the gethui gate; nil_instances
  // needs getnilinstances; the function_* trio mirrors upvalues (presence-only,
  // probeless); genv_get/genv_set need getgenv; script_session_start needs
  // loadstring exactly like executor_compile, while stop/list are
  // scan-exists alwaysListed so a session stays stoppable even if loadstring
  // later disappears. players_snapshot, workspace_raycast and
  // hook_inventory are engine-API-only loader jobs, so they are alwaysListed
  // scan-exists tools like instance_tree. Input tools mirror click's
  // capability/probe/polyfill classes (mouse_button excludes sendevent: the
  // loader resolves only mouse wrappers/VIM/CreateVirtualInput). No new probe
  // ids are invented (probe.getgenv and probe.gethui_typeof already exist). ---
  module_dump: { tool: "module_dump", kind: "client-job", alwaysListed: true },
  modules_list: { tool: "modules_list", kind: "client-job", alwaysListed: true },
  gui_buttons: { tool: "gui_buttons", kind: "client-job", alwaysListed: true },
  nil_instances: {
    tool: "nil_instances", kind: "client-job",
    capabilities: [["getnilinstances"]], probes: [],
  },
  gethui_tree: {
    tool: "gethui_tree", kind: "client-job",
    capabilities: [["gethui"]], probes: ["probe.gethui_typeof"],
  },
  players_snapshot: { tool: "players_snapshot", kind: "client-job", alwaysListed: true },
  workspace_raycast: { tool: "workspace_raycast", kind: "client-job", alwaysListed: true },
  hook_inventory: { tool: "hook_inventory", kind: "client-job", alwaysListed: true },
  function_info: {
    tool: "function_info", kind: "client-job",
    capabilities: [["debug.getinfo", "getinfo"]], probes: [],
  },
  function_constants: {
    tool: "function_constants", kind: "client-job",
    capabilities: [["debug.getconstants", "debug.getconstant"]], probes: [],
  },
  function_protos: {
    tool: "function_protos", kind: "client-job",
    capabilities: [["debug.getprotos"]], probes: [],
  },
  genv_get: {
    tool: "genv_get", kind: "client-job",
    capabilities: [["getgenv"]], probes: ["probe.getgenv"],
  },
  genv_set: {
    tool: "genv_set", kind: "client-job",
    capabilities: [["getgenv"]], probes: ["probe.getgenv"],
  },
  script_session_start: {
    tool: "script_session_start", kind: "client-job",
    capabilities: [["loadstring"]],
  },
  script_session_stop: { tool: "script_session_stop", kind: "client-job", alwaysListed: true },
  script_session_list: { tool: "script_session_list", kind: "client-job", alwaysListed: true },
  // mouse_move/mouse_button are the split halves of click: mousemoveabs/
  // mousemoverel and the mouse1/mouse2 press/click wrappers are tier C
  // standard-api polyfills, so polyfillOk matches click's verdict.
  mouse_move: {
    tool: "mouse_move", kind: "client-job",
    capabilities: [["VirtualInputManager", "mousemoveabs", "mousemoverel"]],
    polyfillOk: true, probes: INPUT_PROBES,
  },
  mouse_button: {
    tool: "mouse_button", kind: "client-job",
    capabilities: [["VirtualInputManager", "mouse1press", "mouse2press", "mouse1click", "mouse2click"]],
    polyfillOk: true, probes: INPUT_PROBES,
  },

  // --- Epic2 tools. file_* are server-side host VFS (no caps/probes);
  // the rest are capability-gated client jobs. Every capability name
  // below is scan-verifiable in the loader CATALOG/LEGACY scan. ---
  http_request: {
    tool: "http_request", kind: "client-job",
    capabilities: [["request", "http_request", "syn.request"]],
    probes: ["probe.http_bridge_health"],
  },
  file_read: { tool: "file_read", kind: "server-side" },
  file_write: { tool: "file_write", kind: "server-side" },
  file_list: { tool: "file_list", kind: "server-side" },
  firesignal: {
    tool: "firesignal", kind: "client-job",
    capabilities: [["firesignal"]], probes: ["probe.fire_events_presence"],
  },
  fireclickdetector: {
    tool: "fireclickdetector", kind: "client-job",
    capabilities: [["fireclickdetector"]], probes: ["probe.fire_events_presence"],
  },
  fireproximityprompt: {
    tool: "fireproximityprompt", kind: "client-job",
    capabilities: [["fireproximityprompt"]], probes: ["probe.fire_events_presence"],
  },
  firetouchinterest: {
    tool: "firetouchinterest", kind: "client-job",
    capabilities: [["firetouchinterest"]], probes: ["probe.fire_events_presence"],
  },
  replicatesignal: {
    tool: "replicatesignal", kind: "client-job",
    capabilities: [["replicatesignal"]], probes: ["probe.fire_events_presence"],
  },
  teleport_queue_write: {
    tool: "teleport_queue_write", kind: "client-job",
    capabilities: [["queue_on_teleport"]],
  },
  clipboard_write: {
    tool: "clipboard_write", kind: "client-job",
    capabilities: [["setclipboard"]],
  },
  clipboard_read: {
    tool: "clipboard_read", kind: "client-job",
    capabilities: [["getclipboard", "setclipboard"]],
  },
  crypt_op: {
    tool: "crypt_op", kind: "client-job",
    capabilities: [["crypt.encrypt", "crypt.decrypt", "crypt.hash", "crypt.base64encode", "lz4compress"]],
    probes: ["probe.crypt_roundtrip", "probe.crypt_hash", "probe.crypt_base64", "probe.lz4_roundtrip"],
  },
  getinstances: {
    tool: "getinstances", kind: "client-job",
    capabilities: [["getinstances"]], probes: ["probe.throttled_enumeration_presence"],
  },
  getloadedmodules: {
    tool: "getloadedmodules", kind: "client-job",
    capabilities: [["getloadedmodules"]], probes: ["probe.throttled_enumeration_presence"],
  },
  getrunnablescripts: {
    tool: "getrunnablescripts", kind: "client-job",
    capabilities: [["getrunnablescripts"]],
  },
  compareinstances: {
    tool: "compareinstances", kind: "client-job",
    capabilities: [["compareinstances"]], probes: ["probe.cloneref_compareinstances"],
  },
  identifyexecutor: {
    tool: "identifyexecutor", kind: "client-job",
    capabilities: [["identifyexecutor"]], probes: ["probe.executor_identity"],
  },
};

// Additive confirmation tier on every entry (classification lives in
// src/security/confirmation.ts; unknown names default to read-only).
for (const [name, req] of Object.entries(TOOL_REQUIREMENTS)) {
  req.tier = tierForTool(name);
}

/** Normalize capabilities to any-of groups (tolerates a flat string[]). */
function groupsOf(req: ToolRequirement): string[][] {
  const caps = (req.capabilities ?? []) as unknown;
  if (!Array.isArray(caps) || caps.length === 0) return [];
  const first = caps[0];
  if (typeof first === "string") return [caps as string[]];
  return caps as string[][];
}

function presentKeySet(present: Record<string, string> | null | undefined): Set<string> {
  const out = new Set<string>();
  if (!present) return out;
  for (const [k, v] of Object.entries(present)) {
    const t = v as unknown;
    if (t === "nil" || t === "undefined" || t === "" || t === false || t === null || t === undefined) continue;
    out.add(k.toLowerCase());
  }
  return out;
}

/** Unwrap a scanReport (flat map or {present}) to a flat present map. */
function scanPresentMap(
  scanReport: EvaluateToolContext["scanReport"],
): Record<string, string> | null {
  if (!scanReport || typeof scanReport !== "object") return null;
  if ("present" in scanReport && scanReport.present && typeof scanReport.present === "object") {
    return scanReport.present as Record<string, string>;
  }
  return scanReport as Record<string, string>;
}

function probeResultOf(
  ctx: EvaluateToolContext,
  probe: string,
): "pass" | "fail" | "skipped" | undefined {
  const results = ctx.probeResults;
  if (!results) return undefined;
  return results[probe] ?? results[probe.replace(/^probe\./, "")];
}

/**
 * Evaluate one tool requirement against the authoritative client's context.
 * Pure; never mutates req or ctx. Returns legacy `reasons` strings plus
 * additive structured `codes` (see file header).
 */
export function evaluateTool(req: ToolRequirement, ctx: EvaluateToolContext): ToolEvaluation {
  const reasons: string[] = [];
  const codes: RequirementReasonCode[] = [];

  // Platform gate first (host tools and any explicit platform:"win32").
  const requiredPlatform = req.platform ?? (req.kind === "host" ? "win32" : undefined);
  if (requiredPlatform === "win32" && typeof ctx.platform === "string" && ctx.platform !== "" && ctx.platform !== "win32") {
    const detail = `platform ${ctx.platform} unsupported: ${req.tool} requires win32`;
    return { enabled: false, reasons: [detail], codes: [{ code: "platform", detail }] };
  }

  // Always-listed kinds need no client, scan, capabilities, or probes.
  if (req.kind === "server-side" || req.kind === "web" || req.kind === "meta") {
    return { enabled: true, reasons, codes };
  }

  if (req.kind === "host") {
    return { enabled: true, reasons, codes };
  }

  // kind === "client-job"
  const groups = groupsOf(req);
  const probes = req.probes ?? [];
  const requiredPass = req.requireProbePass ?? [];

  if (!ctx.clientPresent) {
    // requireProbePass tools are gated (never alwaysListed) so they land
    // here too; the alwaysListed check also requires no required probes.
    if (groups.length === 0 && probes.length === 0 && requiredPass.length === 0 && req.alwaysListed === true) {
      // Ungated loader tools stay listed; the call-time gate produces the
      // no-client error. executor_capabilities is the scan trigger.
      return { enabled: true, reasons, codes };
    }
    const detail = "no client connected";
    return { enabled: false, reasons: [detail], codes: [{ code: "no_client", detail }] };
  }

  // Capability groups: native presence (ctx.present OR scanReport), else
  // polyfill when allowed — via ctx.polyfillAvailable, or (only when a
  // scanReport was explicitly supplied) via availabilityFor() classifying
  // the alternative polyfill/bridge/native.
  const presentKeys = presentKeySet(ctx.present);
  const scanMap = scanPresentMap(ctx.scanReport);
  if (scanMap) for (const k of presentKeySet(scanMap)) presentKeys.add(k);
  const hasScan = scanMap !== null || (ctx.present !== null && ctx.present !== undefined);

  // availabilityFor() is only consulted with an explicit scanReport, so
  // legacy contexts (present:{} + no callback) keep their old verdicts.
  let availability = new Map<string, string>();
  if (scanMap && req.polyfillOk === true) {
    try {
      availability = new Map(availabilityFor(scanMap).map((e) => [e.name.toLowerCase(), e.status]));
    } catch {
      availability = new Map();
    }
  }

  let capsOk = true;
  for (const group of groups) {
    const nativeName = group.find((name) => presentKeys.has(name.toLowerCase()));
    const native = nativeName !== undefined;
    let polyName: string | undefined;
    if (!native && req.polyfillOk === true) {
      polyName = group.find((name) => {
        if (typeof ctx.polyfillAvailable === "function" && ctx.polyfillAvailable(name)) return true;
        const st = availability.get(name.toLowerCase());
        return st === "polyfill" || st === "bridge" || st === "native";
      });
    }
    if (native) continue;
    if (polyName !== undefined) {
      codes.push({
        code: "polyfill_available",
        capability: polyName,
        detail: `capability satisfied by polyfill/bridge (any of: ${group.join(", ")}) via ${polyName}`,
      });
      continue;
    }
    capsOk = false;
    const detail = hasScan
      ? `missing required capability (any of: ${group.join(", ")})`
      : `no capability scan available; missing required capability (any of: ${group.join(", ")})`;
    reasons.push(detail);
    codes.push({ code: "missing_capability", capability: group.join(", "), detail });
  }
  if (!capsOk) return { enabled: false, reasons, codes };

  // Probes: recorded fail disables despite presence; skipped/not-run is
  // enabled-by-presence with an explanatory note (non-strict default) —
  // EXCEPT requireProbePass probes, which must be an explicit "pass".
  let probeFailed = false;
  const seenProbes = new Set<string>();
  for (const probe of [...probes, ...requiredPass]) {
    if (seenProbes.has(probe)) continue;
    seenProbes.add(probe);
    const result = probeResultOf(ctx, probe);
    if (requiredPass.includes(probe)) {
      if (result !== "pass") {
        probeFailed = true;
        const detail = req.tool === "screenshot"
          ? `no executor screenshot API (host_screenshot available): probe ${probe} did not pass (result=${result ?? "not_run"})`
          : `required probe did not pass: ${probe} (result=${result ?? "not_run"})`;
        reasons.push(detail);
        codes.push({ code: "probe_failed", capability: probe, detail });
      }
      continue;
    }
    if (result === "fail") {
      probeFailed = true;
      const detail = `behavioral probe failed: ${probe}`;
      reasons.push(detail);
      codes.push({ code: "probe_failed", capability: probe, detail });
    } else if (result === "skipped" || result === undefined) {
      reasons.push(`behavioral probe not run: ${probe} (enabled by presence)`);
    }
  }
  if (probeFailed) return { enabled: false, reasons, codes };
  return { enabled: true, reasons, codes };
}
