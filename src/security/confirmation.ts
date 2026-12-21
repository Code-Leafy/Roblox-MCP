// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Confirmation tiers for MCP tools.
 *
 * Every tool is classified as one of:
 *   - "read-only"   : observation only; no game/client/host state change
 *   - "mutating"    : changes state but is recoverable/normal operation;
 *                     results carry additive `confirmationTier` + `warnings`
 *   - "destructive" : can destroy data, execute arbitrary code, close/restart
 *                     the host or install autoexec; requires `confirm:true`
 *                     in the tool arguments before dispatch
 *
 * The canonical tier is stored additively on TOOL_REQUIREMENTS entries in
 * src/probe/requirements.ts (see tierForTool). This module is the source of
 * truth for the classification and the confirmation policy.
 */

export type ConfirmationTier = "read-only" | "mutating" | "destructive";

/**
 * Tools that require `confirm:true` on every call. Conditional destructive
 * tools (executor_execute only when preflight hits exist, flow_recorder only
 * for replay execute:true, registry_table only for invoke/call) and the
 * legacy autoexec_install (`confirmed:true` accepted) are enforced at their
 * own call sites / in the central wrapper.
 */
export const STATIC_DESTRUCTIVE_TOOLS: ReadonlySet<string> = new Set([
  "console_clear",
  "instance_set_properties",
  "instance_create",
  "instance_destroy",
  "instance_undo",
  "host_close_roblox",
  "host_restart_roblox",
  "host_launch_uri",
 // joining a server / teleporting / hopping leaves the current server
  // and is not recoverable in-game; gate before dispatch like host_launch_uri.
  "roblox_join_server",
  "teleport_to_place",
  "server_hop",
  "script_library_run",
  "saveinstance_export",
  "profile_prune",
]);

/** All tools whose worst-case behaviour is destructive. */
export const DESTRUCTIVE_TOOLS: ReadonlySet<string> = new Set([
  ...STATIC_DESTRUCTIVE_TOOLS,
  "autoexec_install",
  "executor_execute",
  "flow_recorder",
  "registry_table",
]);

/** Tools that mutate state without routinely destroying it. */
export const MUTATING_TOOLS: ReadonlySet<string> = new Set([
  // server-side state
  "client_select",
  "client_alias",
  "game_notes_save",
  "script_library_save",
  "game_profile",
  "profile_prune",
  "saveinstance_retrieve",
  "saveinstance_bytecode_extract",
  "scripts_harvest",
  // host control / input
  "host_focus_roblox",
  "host_click",
  "host_key",
  "host_type",
  // client input + remotes
  "click",
  "mouse_move",
  "mouse_button",
  "key_press",
  "type_text",
  "remote_fire",
  "network_fire",
  // Epic2 Audit-A fire family + teleport queue + clipboard write + HTTP:
  // these act on the game/client/external services without routinely
  // destroying local data (same tier as remote_fire/network_fire above).
  // crypt_op is a pure transform and stays read-only; clipboard_read,
  // file_read/file_list and the enumeration/identity tools are read-only.
  "firesignal",
  "fireclickdetector",
  "fireproximityprompt",
  "firetouchinterest",
  "replicatesignal",
  "teleport_queue_write",
  "clipboard_write",
  "http_request",
  // client-side state / helpers
  "bookmark",
  "drawing_create",
  "drawing_update",
  "drawing_remove",
  "ws_connect",
  "ws_send",
  "ws_poll",
  "ws_close",
  "remote_spy_start",
  "remote_spy_stop",
  "remote_shadow_start",
  "remote_shadow_stop",
  "watch_start",
  "watch_stop",
  "job_start",
  "job_cancel",
  "remote_watch",
  "status_pill",
  "fpscap_set",
  "thread_identity_set",
  "teleport_queue_clear",
  "signal_extras",
  "remote_schema",
  "remote_shadow_events",
  "saveinstance_retrieve",
  "file_write",
  // ai-assistance Wave 3: getgenv writes and the session runner change
  // client-side state that outlives the call (a session keeps running until
  // script_session_stop asks it to stop).
  "genv_set",
  "script_session_start",
  "script_session_stop",
]);

/** Canonical (worst-case) tier for a tool name. Unknown names default to read-only. */
export function tierForTool(tool: string): ConfirmationTier {
  if (DESTRUCTIVE_TOOLS.has(tool)) return "destructive";
  if (MUTATING_TOOLS.has(tool)) return "mutating";
  return "read-only";
}

/**
 * tier for a *dispatched* call, classified from the arguments that
 * actually ran. Conditional tools (registry_table invoke, flow_recorder
 * replay+execute, signal_extras enabled, game_profile ingest) must not carry
 * destructive/mutating warnings on their read actions, and a dispatched
 * executor_execute must never claim it "requires explicit confirm:true"
 * unless the caller actually confirmed it . The wrapper keeps the
 * canonical `tierForTool` for audit/refusal and uses this only to decorate
 * successful (post-gate) results.
 */
export function tierForCall(tool: string, args: Record<string, unknown> = {}): ConfirmationTier {
  if (tool === "registry_table") {
    if (args.invoke === true || args.action === "call") return "destructive";
    return "read-only";
  }
  if (tool === "flow_recorder") {
    const action = typeof args.action === "string" ? args.action : "";
    if (action === "start" || action === "stop") return "mutating";
    if (action === "replay" && args.execute === true) return "destructive";
    return "read-only";
  }
  if (tool === "signal_extras") {
    return args.enabled === true ? "mutating" : "read-only";
  }
  if (tool === "game_profile") {
    const action = typeof args.action === "string" ? args.action : "";
    return action === "ingest" ? "mutating" : "read-only";
  }
  if (tool === "executor_execute") {
    // Preflight hits refuse pre-dispatch unless confirmed; a confirmed run is
    // honestly destructive, an unconfirmed benign run is ordinary mutation.
    const confirmed = args.confirm === true || args.confirmed === true;
    return confirmed ? "destructive" : "mutating";
  }
  return tierForTool(tool);
}

/** True when the central wrapper must refuse unless `confirm:true`. */
export function requiresStaticConfirmation(tool: string): boolean {
  return STATIC_DESTRUCTIVE_TOOLS.has(tool) || tool === "autoexec_install";
}

/**
 * Runtime confirmation policy for conditional tools. Kept here so tools.ts
 * and tests share one predicate.
 */
export function requiresConditionalConfirmation(tool: string, args: Record<string, unknown>): boolean {
  if (tool === "registry_table") {
    return args.invoke === true || args.action === "call";
  }
  if (tool === "flow_recorder") {
    return args.action === "replay" && args.execute === true;
  }
  // executor_execute is decided from preflight hits inside the handler.
  return false;
}

/** Additive warnings attached to mutating/destructive result bodies. */
export function confirmationWarnings(tier: ConfirmationTier, tool: string): string[] {
  if (tier === "destructive") {
    return [`destructive tool "${tool}": requires explicit confirm:true before dispatch; side effects may be irreversible`];
  }
  if (tier === "mutating") {
    return [`mutating tool "${tool}": changes game/client/host state`];
  }
  return [];
}

/** Error text used by the confirmation_required refusal. */
export function confirmationRefusalMessage(tool: string, extra?: string): string {
  const suffix = extra ? `: ${extra}` : "";
  return `${tool} is destructive and requires confirm:true in the tool arguments before dispatch${suffix}`;
}
