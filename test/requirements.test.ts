// Tests for the tool requirements registry (src/probe/requirements.ts).
// Run: npm run build && node --experimental-strip-types --test test/requirements.test.ts
// Imports ../dist/... per repo pattern, so `npm run build` must have run first.
import { test } from "node:test";
import assert from "node:assert/strict";
import { TOOL_REQUIREMENTS, evaluateTool, type ToolRequirement } from "../dist/probe/requirements.js";
import { requiresStaticConfirmation, tierForTool } from "../dist/security/confirmation.js";

// Hardcoded expected set derived by reading every registerTool(...) call in
// src/tools.ts (64 tools incl. explorer/presentation/DISCOVER/COVERAGE additions)
// plus the 2 meta tools registered alongside them, plus the 15 fix18 wiring
// tools pinned in TOOL_REQUIREMENTS ahead of handler registration, plus
// instance_undo/host_close_roblox/world_to_screen/tool_search = 85 total,
// plus 10 FIX-8 wiring tools (remote_fire, watch x4, job x3,
// scripts_search_corpus, saveinstance_retrieve) = 95 + 17 round2 tools
// (remote_schema, game_dump, autoexec_install, screenshot_diff,
// profile_prune + 12 gated loader jobs) = 112 + bytecode_disasm = 113 + 4 round3
// (roblox_charts, asset_info, executor_compat, host_video_capture) = 117 + client_alias = 118 + executor_compile/reference_graph/game_brief = 121 + flow_recorder/bookmark/api_lookup = 124 + ui_text/dead_remotes = 126 + remote_template/heap_strings/registry_find = 129 + 10 FIX-15 wiring tools = 139 + saveinstance_bytecode_extract = 140 + 19 ai-assistance tools = 159 + 18 Epic2 tools = 177 total.
const EXPECTED_TOOLS = [
  "executor_capabilities", "executor_execute", "executor_status", "client_select",
  "instance_tree", "instance_search", "remote_list", "remote_spy_start",
  "remote_spy_stop", "remote_events", "script_list", "script_search",
  "script_decompile", "screenshot", "click", "key_press", "type_text",
  "console_read", "console_clear", "snapshot_take", "snapshot_diff", "wait_for",
  "game_notes_save", "game_notes_get", "game_notes_search",
  "host_list_roblox", "host_focus_roblox", "host_restart_roblox", "host_launch_uri",
  "host_screenshot", "host_click", "host_key", "host_type",
  "roblox_place_info", "roblox_servers", "roblox_search_games", "roblox_server_pick",
  "roblox_join_server", "game_info", "teleport_to_place", "server_hop",
  "remote_spy_poll", "script_library_save", "script_library_list", "script_library_run",
  "executor_selftest", "executor_tools_status",
  "instance_properties", "instance_find", "class_histogram", "services_inventory",
  "game_explorer_report", "game_tree_render", "script_beautify", "script_outline",
  "game_profile_report", "remote_inventory",
  "script_analyze", "bytecode_constants", "bytecode_disasm", "game_profile",
  "remote_shadow_start", "remote_shadow_stop", "remote_shadow_events", "remote_shadow_query",
  "scripts_harvest", "coverage_report",
  // fix18 wiring tools (registry entries pinned ahead of handlers).
  "drawing_create", "drawing_update", "drawing_remove", "drawing_list",
  "ws_connect", "ws_send", "ws_poll", "ws_close",
  "getconnections", "search_gc", "saveinstance_export", "telemetry",
  "instance_set_properties", "instance_create", "instance_destroy", "instance_undo",
  "host_close_roblox", "world_to_screen", "tool_search",
  // FIX-8 wiring tools.
  "remote_fire", "watch_start", "watch_stop", "watch_events", "watch_list",
  "job_start", "job_status", "job_cancel", "scripts_search_corpus", "saveinstance_retrieve", "saveinstance_bytecode_extract",
  // Round2 wiring tools.
  "remote_schema", "game_dump", "autoexec_install", "screenshot_diff", "profile_prune",
  "fpscap_get", "fpscap_set", "thread_identity_get", "thread_identity_set", "actors_list",
  "metatable_inspect", "hidden_props", "signal_extras", "teleport_queue_read", "teleport_queue_clear",
  "script_provenance", "status_pill",
  // Round3 wiring tools.
  "roblox_charts", "asset_info", "executor_compat", "host_video_capture",
  "client_alias",
  "executor_compile", "reference_graph", "game_brief",
  "flow_recorder", "bookmark", "api_lookup",
  "ui_text", "dead_remotes",
  "remote_template", "heap_strings", "registry_find",
  // FIX-15 wiring tools.
  "bridge_attach", "wait_for_client", "network_list", "network_fire", "script_grep",
  "registry_table", "connections_of", "upvalues", "remote_watch", "job_poll",
  // ai-assistance tools (19; 159 registered).
  "screen_to_world", "module_dump", "modules_list", "gui_buttons", "nil_instances", "gethui_tree",
  "mouse_move", "mouse_button", "players_snapshot", "workspace_raycast",
  "function_info", "function_constants", "function_protos", "genv_get", "genv_set",
  "script_session_start", "script_session_stop", "script_session_list", "hook_inventory",
  // Epic2 tools (18; 177 registered).
  "http_request", "file_read", "file_write", "file_list",
  "firesignal", "fireclickdetector", "fireproximityprompt", "firetouchinterest", "replicatesignal",
  "teleport_queue_write", "clipboard_write", "clipboard_read", "crypt_op",
  "getinstances", "getloadedmodules", "getrunnablescripts",
  "compareinstances", "identifyexecutor",
];

const WIN_CLIENT = { platform: "win32", clientPresent: true } as const;

test("coverage: exactly the 66 registered tools.ts tools + 2 meta + 15 fix18 tools + instance_undo/host_close/world_to_screen/tool_search + 10 FIX-8 wiring tools + 17 round2 tools + bytecode_disasm + 4 round3 tools + client_alias + executor_compile/reference_graph/game_brief + flow_recorder/bookmark/api_lookup + ui_text/dead_remotes + remote_template/heap_strings + 19 ai-assistance tools + 18 Epic2 tools (177 registered)", () => {
  assert.equal(EXPECTED_TOOLS.length, 177);
  assert.deepEqual(Object.keys(TOOL_REQUIREMENTS).sort(), [...EXPECTED_TOOLS].sort());
  for (const [name, req] of Object.entries(TOOL_REQUIREMENTS)) {
    assert.equal(req.tool, name, `registry key/tool mismatch for ${name}`);
  }
});

test("classification counts match verified startup design (89 listed + 88 gated on win32, derived via evaluateTool)", () => {
  const vals = Object.values(TOOL_REQUIREMENTS);
  const byKind = (k: string) => vals.filter((r) => r.kind === k).length;
  assert.equal(vals.length, 177);
  assert.equal(byKind("meta"), 3); // executor_selftest, executor_tools_status, tool_search
  assert.equal(byKind("server-side"), 43); // 40 prior + file_read/file_write/file_list (Epic2)
  assert.equal(byKind("web"), 6); // 4 prior + roblox_charts/asset_info
  assert.equal(byKind("host"), 12); // 10 prior + autoexec_install + host_video_capture (win32)
  assert.equal(byKind("client-job"), 113); // 98 prior + 15 Epic2 client-job tools (file_* are server-side)
  // Derived startup partition (win32, no client): listed + gated = registered.
  const noClientWin = { platform: "win32", clientPresent: false, present: null };
  const listed = vals.filter((r) => evaluateTool(r, noClientWin).enabled).map((r) => r.tool).sort();
  const startupGated = vals.filter((r) => !evaluateTool(r, noClientWin).enabled).map((r) => r.tool).sort();
  assert.equal(listed.length, 89, `startup-listed=${listed.join(",")}`);
  assert.ok(listed.includes("remote_template"), "remote_template server-side listed pre-connect");
  assert.equal(TOOL_REQUIREMENTS.remote_template.kind, "server-side", "remote_template kind");
  assert.ok(!listed.includes("heap_strings"), "heap_strings client-job hidden pre-connect");
  assert.deepEqual(TOOL_REQUIREMENTS.heap_strings.capabilities, [["getgc"]]);
  assert.deepEqual(TOOL_REQUIREMENTS.heap_strings.probes, ["probe.getgc_typeof"]);
  assert.ok(listed.includes("screenshot"), "screenshot server-side listed pre-connect (host fallback)");
  assert.ok(listed.includes("client_alias"), "client_alias server-side listed pre-connect");
  assert.equal(TOOL_REQUIREMENTS.client_alias.kind, "server-side", "client_alias kind");
  assert.ok(listed.includes("reference_graph") && listed.includes("game_brief"), "reference_graph/game_brief server-side listed pre-connect");
  assert.equal(startupGated.length, 88, `startup-gated=${startupGated.join(",")}`);
  assert.equal(listed.length + startupGated.length, vals.length);
  assert.deepEqual(startupGated, [
    "actors_list",
    "bookmark",
    "bytecode_constants", "bytecode_disasm", "class_histogram", "click", "clipboard_read", "clipboard_write", "compareinstances", "connections_of", "crypt_op",
    "drawing_create", "drawing_list", "drawing_remove", "drawing_update",
    "executor_compile",
    "fireclickdetector", "fireproximityprompt", "firesignal", "firetouchinterest",
    "flow_recorder",
    "fpscap_get", "fpscap_set",
    "function_constants", "function_info", "function_protos",
    "game_dump", "game_tree_render", "genv_get", "genv_set", "getconnections", "gethui_tree", "getinstances", "getloadedmodules", "getrunnablescripts",
    "heap_strings", "hidden_props", "http_request", "identifyexecutor",
    "instance_create", "instance_destroy", "instance_find", "instance_properties", "instance_set_properties", "instance_undo",
    "key_press", "metatable_inspect", "mouse_button", "mouse_move", "network_fire", "network_list", "nil_instances",
    "registry_find", "registry_table", "remote_events",
    "remote_fire", "remote_inventory", "remote_shadow_events", "remote_shadow_start", "remote_shadow_stop",
    "remote_spy_start", "remote_spy_stop", "replicatesignal", "script_analyze",
    "script_beautify", "script_decompile", "script_grep", "script_outline", "script_provenance", "script_session_start", "scripts_harvest",
    "search_gc", "services_inventory", "signal_extras", "status_pill",
    "telemetry", "teleport_queue_clear", "teleport_queue_read", "teleport_queue_write", "thread_identity_get", "thread_identity_set", "type_text", "ui_text", "upvalues",
    "ws_close", "ws_connect", "ws_poll", "ws_send",
  ]);
  assert.ok(listed.includes("api_lookup"), "api_lookup server-side listed pre-connect");
  assert.equal(TOOL_REQUIREMENTS.api_lookup.kind, "server-side", "api_lookup kind");
  assert.ok(listed.includes("dead_remotes"), "dead_remotes server-side listed pre-connect");
  assert.equal(TOOL_REQUIREMENTS.dead_remotes.kind, "server-side", "dead_remotes kind");
  assert.ok(!listed.includes("ui_text"), "ui_text client-job hidden pre-connect (status_pill mirror)");
  assert.equal(TOOL_REQUIREMENTS.ui_text.kind, "client-job", "ui_text kind");
  assert.equal(TOOL_REQUIREMENTS.ui_text.capabilities, undefined, "ui_text has no capability gate");
  assert.equal(TOOL_REQUIREMENTS.ui_text.alwaysListed, undefined, "ui_text mirrors status_pill (no alwaysListed)");
  for (const n of ["flow_recorder", "bookmark"]) {
    assert.ok(!listed.includes(n), `${n} client-job hidden pre-connect (status_pill mirror)`);
    assert.equal(TOOL_REQUIREMENTS[n]?.kind, "client-job", `${n} kind`);
    assert.equal(TOOL_REQUIREMENTS[n]?.capabilities, undefined, `${n} has no capability gate`);
    assert.equal(TOOL_REQUIREMENTS[n]?.alwaysListed, undefined, `${n} mirrors status_pill (no alwaysListed)`);
  }
  assert.ok(listed.includes("game_profile"), "game_profile server-side listed pre-connect");
  assert.ok(listed.includes("remote_shadow_query"), "remote_shadow_query server-side listed pre-connect");
  assert.ok(listed.includes("coverage_report"), "coverage_report server-side listed pre-connect");
  // FIX-8: server-side new tools (watch x4, job x3, corpus search, saveinstance
  // retrieve) listed pre-connect; remote_fire alone is client-job hidden.
  for (const n of ["watch_start", "watch_stop", "watch_events", "watch_list", "job_start", "job_status", "job_cancel", "scripts_search_corpus", "saveinstance_retrieve"]) {
    assert.ok(listed.includes(n), `${n} server-side listed pre-connect`);
    assert.equal(TOOL_REQUIREMENTS[n]?.kind, "server-side", `${n} kind`);
    assert.equal(TOOL_REQUIREMENTS[n]?.capabilities, undefined, `${n} has no capability gate`);
  }
  for (const n of ["remote_fire"]) {
    assert.ok(!listed.includes(n), `${n} client-job hidden pre-connect`);
    assert.equal(TOOL_REQUIREMENTS[n]?.kind, "client-job", `${n} kind`);
    assert.equal(TOOL_REQUIREMENTS[n]?.capabilities, undefined, `${n} has no capability gate`);
  }
  // Round2: server-side + win32 host tools listed pre-connect; client-jobs hidden.
  for (const n of ["remote_schema", "screenshot_diff", "profile_prune", "autoexec_install"]) {
    assert.ok(listed.includes(n), `${n} listed pre-connect on win32`);
  }
  assert.equal(TOOL_REQUIREMENTS.autoexec_install.kind, "host");
  assert.equal(TOOL_REQUIREMENTS.autoexec_install.platform, "win32");
  for (const n of ["game_dump", "fpscap_get", "status_pill"]) {
    assert.ok(!listed.includes(n), `${n} client-job hidden pre-connect`);
  }
  // Round2 capability names align EXACTLY with loader round2GatedFn names.
  assert.deepEqual(TOOL_REQUIREMENTS.fpscap_get.capabilities, [["getfpscap"]]);
  assert.deepEqual(TOOL_REQUIREMENTS.fpscap_set.capabilities, [["setfpscap"]]);
  assert.deepEqual(TOOL_REQUIREMENTS.thread_identity_get.capabilities, [["getthreadidentity"]]);
  assert.deepEqual(TOOL_REQUIREMENTS.thread_identity_set.capabilities, [["setthreadidentity"]]);
  assert.deepEqual(TOOL_REQUIREMENTS.actors_list.capabilities, [["getactors"]]);
  assert.deepEqual(TOOL_REQUIREMENTS.metatable_inspect.capabilities, [["getrawmetatable"]]);
  assert.deepEqual(TOOL_REQUIREMENTS.hidden_props.capabilities, [["gethiddenproperty"]]);
  assert.deepEqual(TOOL_REQUIREMENTS.teleport_queue_read.capabilities, [["getteleportqueue", "queue_on_teleport"]]);
  assert.deepEqual(TOOL_REQUIREMENTS.teleport_queue_clear.capabilities, [["clearteleportqueue", "clear_teleport_queue"]]);
  assert.deepEqual(TOOL_REQUIREMENTS.script_provenance.capabilities, [["getcallingscript", "getscriptfromthread"]]);
  // Round3: web/server/host tools all listed pre-connect on win32.
  for (const n of ["roblox_charts", "asset_info", "executor_compat", "host_video_capture"]) {
    assert.ok(listed.includes(n), `${n} listed pre-connect on win32`);
  }
  assert.equal(TOOL_REQUIREMENTS.roblox_charts.kind, "web");
  assert.equal(TOOL_REQUIREMENTS.asset_info.kind, "web");
  assert.equal(TOOL_REQUIREMENTS.executor_compat.kind, "server-side");
  assert.equal(TOOL_REQUIREMENTS.host_video_capture.kind, "host");
  assert.equal(TOOL_REQUIREMENTS.host_video_capture.platform, "win32");
  assert.equal(evaluateTool(TOOL_REQUIREMENTS.host_video_capture, { platform: "linux", clientPresent: false }).enabled, false, "host_video_capture win32-only");
  assert.equal(TOOL_REQUIREMENTS.signal_extras.capabilities, undefined, "signal_extras extras are optional in the loader");
  assert.equal(TOOL_REQUIREMENTS.status_pill.capabilities, undefined, "status_pill is pure Luau");
  const gated = vals.filter((r) => (r.capabilities?.length ?? 0) > 0).map((r) => r.tool).sort();
  assert.deepEqual(gated, [
    "actors_list",
    "bytecode_constants", "bytecode_disasm", "click", "clipboard_read", "clipboard_write", "compareinstances", "connections_of", "crypt_op",
    "drawing_create", "drawing_list", "drawing_remove", "drawing_update",
    "executor_compile",
    "fireclickdetector", "fireproximityprompt", "firesignal", "firetouchinterest",
    "fpscap_get", "fpscap_set",
    "function_constants", "function_info", "function_protos",
    "genv_get", "genv_set", "getconnections", "gethui_tree", "getinstances", "getloadedmodules", "getrunnablescripts", "heap_strings", "hidden_props", "http_request", "identifyexecutor", "key_press", "metatable_inspect", "mouse_button", "mouse_move", "nil_instances", "registry_find", "registry_table", "remote_events",
    "remote_spy_start", "remote_spy_stop", "replicatesignal", "script_analyze",
    "script_beautify", "script_decompile", "script_grep", "script_outline", "script_provenance", "script_session_start", "search_gc", "telemetry", "teleport_queue_clear", "teleport_queue_read", "teleport_queue_write", "thread_identity_get", "thread_identity_set", "type_text", "upvalues",
    "ws_close", "ws_connect", "ws_poll", "ws_send",
  ]);
  // Capability lists verbatim from REQUIRED_FOR_TOOL in src/capabilities.ts.
  assert.deepEqual(TOOL_REQUIREMENTS.script_decompile.capabilities, [["decompile", "getscriptbytecode"]]);
  assert.deepEqual(TOOL_REQUIREMENTS.remote_spy_start.capabilities, [["hookmetamethod", "hookfunction"]]);
  assert.deepEqual(TOOL_REQUIREMENTS.click.capabilities, [["VirtualInputManager", "keypress", "mouse1press", "mouse1click", "mousemoveabs", "sendevent"]]);
  // Screenshot routing: server-side, no capability/probe gate (handler is
  // executor-first, host fallback; setclipboard alone routes to host).
  assert.equal(TOOL_REQUIREMENTS.screenshot.kind, "server-side");
  assert.equal(TOOL_REQUIREMENTS.screenshot.capabilities, undefined);
  assert.equal(TOOL_REQUIREMENTS.screenshot.probes, undefined);
  assert.equal(TOOL_REQUIREMENTS.screenshot.requireProbePass, undefined);
});

test("classification spot checks", () => {
  assert.equal(TOOL_REQUIREMENTS.host_screenshot.kind, "host");
  assert.equal(TOOL_REQUIREMENTS.host_screenshot.platform, "win32");
  assert.equal(TOOL_REQUIREMENTS.roblox_servers.kind, "web");
  assert.equal(TOOL_REQUIREMENTS.script_decompile.kind, "client-job");
  assert.deepEqual(TOOL_REQUIREMENTS.script_decompile.capabilities, [["decompile", "getscriptbytecode"]]);
  assert.equal(TOOL_REQUIREMENTS.remote_spy_start.kind, "client-job");
  assert.deepEqual(TOOL_REQUIREMENTS.remote_spy_start.capabilities, [["hookmetamethod", "hookfunction"]]);
  assert.equal(TOOL_REQUIREMENTS.executor_selftest.kind, "meta");
  assert.equal(TOOL_REQUIREMENTS.executor_tools_status.kind, "meta");
  assert.equal(TOOL_REQUIREMENTS.executor_capabilities.alwaysListed, true);
  // DISCOVER additions: analyze/bytecode are gated client-jobs; profile is server-side.
  assert.equal(TOOL_REQUIREMENTS.script_analyze.kind, "client-job");
  assert.deepEqual(TOOL_REQUIREMENTS.script_analyze.capabilities, [["decompile", "getscriptbytecode"]]);
  assert.equal(TOOL_REQUIREMENTS.bytecode_constants.kind, "client-job");
  assert.deepEqual(TOOL_REQUIREMENTS.bytecode_constants.capabilities, [["getscriptbytecode"]]);
  // DECOMPILE: bytecode_disasm needs getscriptbytecode specifically; decompile_quality (decompile()-only) must NOT gate it.
  assert.equal(TOOL_REQUIREMENTS.bytecode_disasm.kind, "client-job");
  assert.deepEqual(TOOL_REQUIREMENTS.bytecode_disasm.capabilities, [["getscriptbytecode"]]);
  assert.deepEqual(TOOL_REQUIREMENTS.bytecode_disasm.probes, ["probe.script_enumeration", "probe.decompile_first_script"]);
  assert.equal(evaluateTool(TOOL_REQUIREMENTS.bytecode_disasm, { platform: "win32", clientPresent: false, present: null }).enabled, false, "bytecode_disasm hidden pre-connect");
  assert.equal(evaluateTool(TOOL_REQUIREMENTS.bytecode_disasm, { ...WIN_CLIENT, present: { getscriptbytecode: "function" } }).enabled, true, "bytecode_disasm enabled by getscriptbytecode presence");
  assert.equal(evaluateTool(TOOL_REQUIREMENTS.bytecode_disasm, { ...WIN_CLIENT, present: { decompile: "function" } }).enabled, false, "decompile alone does not enable bytecode_disasm");
  assert.equal(TOOL_REQUIREMENTS.game_profile.kind, "server-side");
  assert.equal(TOOL_REQUIREMENTS.executor_compile.kind, "client-job");
  assert.deepEqual(TOOL_REQUIREMENTS.executor_compile.capabilities, [["loadstring"]]);
  assert.equal(TOOL_REQUIREMENTS.reference_graph.kind, "server-side");
  assert.equal(TOOL_REQUIREMENTS.game_brief.kind, "server-side");
  assert.equal(TOOL_REQUIREMENTS.dead_remotes.kind, "server-side");
  assert.equal(TOOL_REQUIREMENTS.ui_text.kind, "client-job");
});

test("meta/server-side/web are exempt (enabled with no client, any platform)", () => {
  const ctx = { platform: "linux", clientPresent: false, present: null };
  for (const name of ["executor_selftest", "executor_tools_status", "executor_status", "roblox_servers", "game_notes_get", "game_profile"]) {
    const r = evaluateTool(TOOL_REQUIREMENTS[name], ctx);
    assert.equal(r.enabled, true, `${name} should be always enabled`);
  }
});

test("no-client matrix: gated client-job disabled, scan trigger stays listed", () => {
  const ctx = { platform: "win32", clientPresent: false, present: null };
  const dec = evaluateTool(TOOL_REQUIREMENTS.script_decompile, ctx);
  assert.equal(dec.enabled, false);
  assert.ok(dec.reasons.some((r) => r.includes("no client connected")), dec.reasons.join("; "));
  const spy = evaluateTool(TOOL_REQUIREMENTS.remote_spy_start, ctx);
  assert.equal(spy.enabled, false);
  // Current startupDesign: 60 listed on win32 incl. executor_capabilities/world_to_screen/tool_search/host_close_roblox + server-side FIX-8 tools (watch x4, job tools, corpus search, saveinstance retrieve) + round2 server-side/host tools; remote_fire alone is client-job hidden pre-connect.
  for (const n of ["script_analyze", "bytecode_constants"]) {
    const r = evaluateTool(TOOL_REQUIREMENTS[n], ctx);
    assert.equal(r.enabled, false, `${n} hidden pre-connect`);
    assert.ok(r.reasons.some((x) => x.includes("no client connected")), `${n}: ${r.reasons.join("; ")}`);
  }
  assert.equal(evaluateTool(TOOL_REQUIREMENTS.executor_capabilities, ctx).enabled, true);
  assert.equal(evaluateTool(TOOL_REQUIREMENTS.executor_execute, ctx).enabled, true);
});

test("host tools require win32 only", () => {
  assert.equal(evaluateTool(TOOL_REQUIREMENTS.host_screenshot, { platform: "win32", clientPresent: false }).enabled, true);
  const blocked = evaluateTool(TOOL_REQUIREMENTS.host_screenshot, { platform: "linux", clientPresent: false });
  assert.equal(blocked.enabled, false);
  assert.ok(blocked.reasons.some((r) => r.includes("win32")), blocked.reasons.join("; "));
});

test("Solara-like present map (hooks missing) disables remote spy with reason", () => {
  const present = { decompile: "function", loadstring: "function", getgenv: "function" };
  const r = evaluateTool(TOOL_REQUIREMENTS.remote_spy_start, { ...WIN_CLIENT, present, probeResults: { "probe.hooks_presence": "pass" } });
  assert.equal(r.enabled, false);
  assert.ok(r.reasons.some((x) => x.includes("hookmetamethod")), r.reasons.join("; "));
  // Same scan enables decompile by presence (behavioral probe not run -> note).
  const dec = evaluateTool(TOOL_REQUIREMENTS.script_decompile, { ...WIN_CLIENT, present });
  assert.equal(dec.enabled, true);
  assert.ok(dec.reasons.some((x) => x.includes("behavioral probe not run")), dec.reasons.join("; "));
});

test("polyfill satisfies only when polyfillOk (click yes, decompile never)", () => {
  const poly = (name: string) => name === "mouse1click";
  const click = evaluateTool(TOOL_REQUIREMENTS.click, { ...WIN_CLIENT, present: {}, polyfillAvailable: poly });
  assert.equal(click.enabled, true, click.reasons.join("; "));
  const clickNoPoly = evaluateTool(TOOL_REQUIREMENTS.click, { ...WIN_CLIENT, present: {} });
  assert.equal(clickNoPoly.enabled, false);
  // decompile/getscriptbytecode are tier D: a polyfill claim must not enable.
  const dec = evaluateTool(TOOL_REQUIREMENTS.script_decompile, {
    ...WIN_CLIENT, present: {}, polyfillAvailable: () => true,
  });
  assert.equal(dec.enabled, false);
});

test("probe fail disables despite presence; probe skipped enables by presence", () => {
  const present = { decompile: "function" };
  const failed = evaluateTool(TOOL_REQUIREMENTS.script_decompile, {
    ...WIN_CLIENT, present, probeResults: { "probe.decompile_first_script": "fail" },
  });
  assert.equal(failed.enabled, false);
  assert.ok(failed.reasons.some((r) => r.includes("probe.decompile_first_script")), failed.reasons.join("; "));

  const skipped = evaluateTool(TOOL_REQUIREMENTS.script_decompile, {
    ...WIN_CLIENT, present, probeResults: { "probe.decompile_first_script": "skipped", "probe.script_enumeration": "pass" },
  });
  assert.equal(skipped.enabled, true);
  assert.ok(skipped.reasons.some((r) => r.includes("behavioral probe not run")), skipped.reasons.join("; "));
});

test("presence matching mirrors gate(): case-insensitive, nil counts absent, no scan disables gated", () => {
  const ok = evaluateTool(TOOL_REQUIREMENTS.script_decompile, { ...WIN_CLIENT, present: { Decompile: "function" } });
  assert.equal(ok.enabled, true);
  const nilVal = evaluateTool(TOOL_REQUIREMENTS.script_decompile, { ...WIN_CLIENT, present: { decompile: "nil", getscriptbytecode: "undefined" } });
  assert.equal(nilVal.enabled, false);
  const noScan = evaluateTool(TOOL_REQUIREMENTS.script_decompile, { ...WIN_CLIENT, present: null });
  assert.equal(noScan.enabled, false);
  assert.ok(noScan.reasons.some((r) => r.includes("no capability scan")), noScan.reasons.join("; "));
  // Flat capabilities array tolerated at runtime as one any-of group.
  const flat = { tool: "custom", kind: "client-job", capabilities: ["decompile", "getscriptbytecode"] } as unknown as ToolRequirement;
  assert.equal(evaluateTool(flat, { ...WIN_CLIENT, present: { getscriptbytecode: "function" } }).enabled, true);
});

test("screenshot routing: server-side always enabled (no client / setclipboard-only routes to host at call time)", () => {
  const req = TOOL_REQUIREMENTS.screenshot;
  assert.equal(req.kind, "server-side");
  // No client, no scan: enabled (handler falls back to host capture).
  assert.equal(evaluateTool(req, { platform: "win32", clientPresent: false, present: null }).enabled, true);
  // setclipboard-only present map: enabled (never selects executor path;
  // routing is handler-side, listing stays on).
  const clipOnly = evaluateTool(req, { ...WIN_CLIENT, present: { setclipboard: "function" } });
  assert.equal(clipOnly.enabled, true, clipOnly.reasons.join("; "));
  // Probe history no longer gates screenshot listing either way.
  const failed = evaluateTool(req, { ...WIN_CLIENT, present: { takescreenshot: "function" }, probeResults: { "probe.screenshot_capture": "fail" } });
  assert.equal(failed.enabled, true, failed.reasons.join("; "));
});

test("host_screenshot unaffected by executor screenshot probe/capability", () => {
  const r = evaluateTool(TOOL_REQUIREMENTS.host_screenshot, { ...WIN_CLIENT, present: {}, probeResults: { "probe.screenshot_capture": "fail" } });
  assert.equal(r.enabled, true);
  assert.deepEqual(r.codes, []);
});

test("scan-derived requirements: scanReport presence satisfies without ctx.present or probe run", () => {
  // decompile via NEW scan present map; behavioral probes not run -> note, enabled.
  const dec = evaluateTool(TOOL_REQUIREMENTS.script_decompile, {
    ...WIN_CLIENT, present: null, scanReport: { present: { decompile: "function" } },
  });
  assert.equal(dec.enabled, true, dec.reasons.join("; "));
  assert.ok(dec.reasons.some((x) => x.includes("behavioral probe not run")), dec.reasons.join("; "));
  // Flat scan map form also works.
  const flat = evaluateTool(TOOL_REQUIREMENTS.script_decompile, {
    ...WIN_CLIENT, present: null, scanReport: { getscriptbytecode: "function" },
  });
  assert.equal(flat.enabled, true, flat.reasons.join("; "));
  // Probe fail still overrides scan presence.
  const failed = evaluateTool(TOOL_REQUIREMENTS.script_decompile, {
    ...WIN_CLIENT, present: null, scanReport: { present: { decompile: "function" } },
    probeResults: { "probe.decompile_first_script": "fail" },
  });
  assert.equal(failed.enabled, false);
  assert.ok(failed.codes.some((c) => c.code === "probe_failed"), JSON.stringify(failed.codes));
  // Scan with nil values counts absent.
  const nilScan = evaluateTool(TOOL_REQUIREMENTS.script_decompile, {
    ...WIN_CLIENT, present: null, scanReport: { present: { decompile: "nil" } },
  });
  assert.equal(nilScan.enabled, false);
});

test("scan-derived polyfill: availabilityFor polyfill satisfies click only when scanReport supplied + polyfillOk", () => {
  // mouse1click is tier C standard-api in the catalog: with an explicit
  // scanReport, availabilityFor classifies it polyfill and click enables.
  const viaScan = evaluateTool(TOOL_REQUIREMENTS.click, {
    ...WIN_CLIENT, present: null, scanReport: { present: { getgenv: "function" } },
  });
  assert.equal(viaScan.enabled, true, viaScan.reasons.join("; "));
  assert.ok(viaScan.codes.some((c) => c.code === "polyfill_available"), JSON.stringify(viaScan.codes));
  // Without scanReport, legacy semantics unchanged: no callback -> disabled.
  const legacy = evaluateTool(TOOL_REQUIREMENTS.click, { ...WIN_CLIENT, present: {} });
  assert.equal(legacy.enabled, false);
  // decompile (polyfillOk unset, tier D) never satisfied by scan availability.
  const dec = evaluateTool(TOOL_REQUIREMENTS.script_decompile, {
    ...WIN_CLIENT, present: null, scanReport: { present: {} },
  });
  assert.equal(dec.enabled, false);
});

test("structured codes: platform/no_client/missing_capability/probe_failed/polyfill_available shapes", () => {
  const platform = evaluateTool(TOOL_REQUIREMENTS.host_screenshot, { platform: "linux", clientPresent: false });
  assert.deepEqual(platform.codes.map((c) => c.code), ["platform"]);
  assert.equal(typeof platform.codes[0].detail, "string");

  const noClient = evaluateTool(TOOL_REQUIREMENTS.script_decompile, { platform: "win32", clientPresent: false, present: null });
  assert.deepEqual(noClient.codes.map((c) => c.code), ["no_client"]);

  const missing = evaluateTool(TOOL_REQUIREMENTS.script_decompile, { ...WIN_CLIENT, present: {} });
  assert.ok(missing.codes.some((c) => c.code === "missing_capability" && (c.capability ?? "").includes("decompile")), JSON.stringify(missing.codes));

  const probeFailed = evaluateTool(TOOL_REQUIREMENTS.script_decompile, {
    ...WIN_CLIENT, present: { decompile: "function" }, probeResults: { "probe.decompile_first_script": "fail" },
  });
  assert.ok(probeFailed.codes.some((c) => c.code === "probe_failed" && (c.capability ?? "").includes("decompile_first_script")), JSON.stringify(probeFailed.codes));

  const poly = evaluateTool(TOOL_REQUIREMENTS.click, {
    ...WIN_CLIENT, present: {}, polyfillAvailable: (n: string) => n === "mouse1click",
  });
  assert.equal(poly.enabled, true);
  assert.ok(poly.codes.some((c) => c.code === "polyfill_available" && c.capability === "mouse1click"), JSON.stringify(poly.codes));

  // Every evaluation carries a codes array (empty when cleanly enabled).
  const clean = evaluateTool(TOOL_REQUIREMENTS.executor_status, { platform: "win32", clientPresent: false });
  assert.equal(clean.enabled, true);
  assert.ok(Array.isArray(clean.codes));
  for (const c of [...platform.codes, ...noClient.codes, ...missing.codes, ...probeFailed.codes, ...poly.codes]) {
    assert.ok(["missing_capability", "probe_failed", "no_client", "platform", "polyfill_available"].includes(c.code), c.code);
    assert.ok(typeof c.detail === "string" && c.detail.length > 0);
  }
});

test("fix18 wiring entries: pinned names, kinds, capabilities and probes", () => {
  for (const n of ["drawing_create", "drawing_update", "drawing_remove", "drawing_list", "ws_connect", "ws_send", "ws_poll", "ws_close", "getconnections", "search_gc", "saveinstance_export", "telemetry", "instance_set_properties", "instance_create", "instance_destroy"]) {
    assert.equal(TOOL_REQUIREMENTS[n]?.kind, "client-job", n);
    assert.equal(TOOL_REQUIREMENTS[n]?.tool, n, n);
  }
  assert.deepEqual(TOOL_REQUIREMENTS.drawing_create.capabilities, [["Drawing.new"]]);
  assert.deepEqual(TOOL_REQUIREMENTS.drawing_create.probes, ["probe.drawing_new_temp"]);
  assert.deepEqual(TOOL_REQUIREMENTS.ws_connect.probes, ["probe.websocket_connect_typeof"]);
  assert.deepEqual(TOOL_REQUIREMENTS.getconnections.capabilities, [["getconnections"]]);
  assert.deepEqual(TOOL_REQUIREMENTS.search_gc.capabilities, [["getgc", "filtergc"]]);
  // D11: saveinstance_export is ungated (pure-Luau builtin; executor fallback
  // detected from the cached scan at call time, not via listing gates/probes).
  assert.equal(TOOL_REQUIREMENTS.saveinstance_export.alwaysListed, true);
  assert.equal(TOOL_REQUIREMENTS.saveinstance_export.capabilities, undefined);
  assert.equal(TOOL_REQUIREMENTS.saveinstance_export.probes, undefined);
  const siListed = evaluateTool(TOOL_REQUIREMENTS.saveinstance_export, { platform: "win32", clientPresent: false, present: null });
  assert.equal(siListed.enabled, true, "saveinstance_export always listed pre-connect (D11)");
  assert.deepEqual(TOOL_REQUIREMENTS.telemetry.probes, ["probe.telemetry_sources"]);
  // No-client: all fix18 wiring tools hidden pre-connect (no_client code).
  for (const n of ["drawing_create", "ws_connect", "telemetry", "instance_create"]) {
    const r = evaluateTool(TOOL_REQUIREMENTS[n], { platform: "win32", clientPresent: false, present: null });
    assert.equal(r.enabled, false, n);
    assert.ok(r.codes.some((c) => c.code === "no_client"), `${n}: ${JSON.stringify(r.codes)}`);
  }
  // Scan-derived enable for a fix18 gated tool (capability present, probe not run).
  const gc = evaluateTool(TOOL_REQUIREMENTS.search_gc, {
    ...WIN_CLIENT, present: null, scanReport: { present: { getgc: "function" } },
  });
  assert.equal(gc.enabled, true, gc.reasons.join("; "));
});

// B5a (Tier-BC regression): destructive tools must require confirm:true
// BEFORE dispatch. Tier-BC live pass confirmed these were correctly
// withheld unconfirmed ("intentionally withheld behind unconfirmed
// destructive gates"); this pins the predicate the tools.ts wrapper
// consults pre-handler (requiresStaticConfirmation) plus the canonical
// tier, so a future registry/catalog edit cannot silently downgrade one.
// No product change was needed: all 8 already gated (autoexec_install via
// its special case in requiresStaticConfirmation, not STATIC set alone).
test("B5a: destructive tools require static confirmation (refuse-without-dispatch predicate)", () => {
  const destructive = [
    "saveinstance_export", "profile_prune", "autoexec_install", "host_restart_roblox",
    "host_close_roblox", "roblox_join_server", "teleport_to_place", "server_hop",
  ];
  for (const name of destructive) {
    assert.equal(requiresStaticConfirmation(name), true, `${name} must require confirm before dispatch`);
    assert.equal(tierForTool(name), "destructive", `${name} canonical tier`);
    assert.equal(TOOL_REQUIREMENTS[name]?.tier, "destructive", `${name} TOOL_REQUIREMENTS tier`);
  }
  // Worst-case tier wins even where a tool also appears in the mutating
  // list (profile_prune): destructive must not leak through as mutating.
  assert.equal(tierForTool("profile_prune"), "destructive");
  // Near-misses that must NOT be swept into the destructive gate:
  // saveinstance_retrieve is a read of a prior export; teleport_queue_read
  // is read-only; teleport_queue_clear is mutating but not in the B5a set.
  assert.equal(requiresStaticConfirmation("saveinstance_retrieve"), false);
  assert.equal(requiresStaticConfirmation("teleport_queue_read"), false);
  assert.equal(tierForTool("teleport_queue_read"), "read-only");
  assert.notEqual(tierForTool("teleport_queue_clear"), "destructive");
});

// teleport_queue_read any-of (validated Tier-A semantics): native getter
// OR queue_on_teleport (loader shadow mirror only) enables listing; the
// shadow alternative does not prove a native getter or pre-load entries
// (handler reports source/shadowWrapped/caveat — loader-side labelling).
// Probeless (the former *_typeof probe id had no runner): enabled by
// presence only, never gated on a probe pass/fail.
test("teleport_queue_read gate: any-of [getteleportqueue, queue_on_teleport], neither disables", () => {
  const req = TOOL_REQUIREMENTS.teleport_queue_read;
  assert.deepEqual(req.capabilities, [["getteleportqueue", "queue_on_teleport"]]);
  assert.equal(evaluateTool(req, { ...WIN_CLIENT, present: { getteleportqueue: "function" } }).enabled, true);
  assert.equal(evaluateTool(req, { ...WIN_CLIENT, present: { queue_on_teleport: "function" } }).enabled, true);
  assert.equal(evaluateTool(req, { ...WIN_CLIENT, present: {} }).enabled, false);
  assert.equal(evaluateTool(req, { ...WIN_CLIENT, present: { queue_on_teleport: "nil", getteleportqueue: "nil" } }).enabled, false);
  const noProbeRun = evaluateTool(req, { ...WIN_CLIENT, present: { getteleportqueue: "function" }, probeResults: {} });
  assert.equal(noProbeRun.enabled, true, noProbeRun.reasons.join("; "));
});

// Epic2 (18 tools): file_* are server-side host VFS (always listed, no
// caps/probes); the 15 client-jobs are capability-gated and hidden
// pre-connect. Every capability name is scan-verifiable (CATALOG/LEGACY).
test("Epic2 entries: pinned kinds, capabilities and probes", () => {
  for (const n of ["file_read", "file_write", "file_list"]) {
    assert.equal(TOOL_REQUIREMENTS[n]?.kind, "server-side", n);
    assert.equal(TOOL_REQUIREMENTS[n]?.capabilities, undefined, n);
    assert.equal(TOOL_REQUIREMENTS[n]?.probes, undefined, n);
    assert.equal(evaluateTool(TOOL_REQUIREMENTS[n], { platform: "win32", clientPresent: false, present: null }).enabled, true, `${n} listed pre-connect`);
  }
  assert.deepEqual(TOOL_REQUIREMENTS.http_request.capabilities, [["request", "http_request", "syn.request"]]);
  assert.deepEqual(TOOL_REQUIREMENTS.http_request.probes, ["probe.http_bridge_health"]);
  for (const n of ["firesignal", "fireclickdetector", "fireproximityprompt", "firetouchinterest", "replicatesignal"]) {
    assert.equal(TOOL_REQUIREMENTS[n]?.kind, "client-job", n);
    assert.deepEqual(TOOL_REQUIREMENTS[n]?.capabilities, [[n]], n);
    assert.deepEqual(TOOL_REQUIREMENTS[n]?.probes, ["probe.fire_events_presence"], n);
  }
  assert.deepEqual(TOOL_REQUIREMENTS.teleport_queue_write.capabilities, [["queue_on_teleport"]]);
  assert.equal(TOOL_REQUIREMENTS.teleport_queue_write.probes, undefined);
  assert.deepEqual(TOOL_REQUIREMENTS.clipboard_write.capabilities, [["setclipboard"]]);
  assert.equal(TOOL_REQUIREMENTS.clipboard_write.probes, undefined);
  assert.deepEqual(TOOL_REQUIREMENTS.clipboard_read.capabilities, [["getclipboard", "setclipboard"]]);
  assert.equal(TOOL_REQUIREMENTS.clipboard_read.probes, undefined);
  assert.deepEqual(TOOL_REQUIREMENTS.crypt_op.capabilities, [["crypt.encrypt", "crypt.decrypt", "crypt.hash", "crypt.base64encode", "lz4compress"]]);
  assert.deepEqual(TOOL_REQUIREMENTS.crypt_op.probes, ["probe.crypt_roundtrip", "probe.crypt_hash", "probe.crypt_base64", "probe.lz4_roundtrip"]);
  assert.deepEqual(TOOL_REQUIREMENTS.getinstances.capabilities, [["getinstances"]]);
  assert.deepEqual(TOOL_REQUIREMENTS.getinstances.probes, ["probe.throttled_enumeration_presence"]);
  assert.deepEqual(TOOL_REQUIREMENTS.getloadedmodules.capabilities, [["getloadedmodules"]]);
  assert.deepEqual(TOOL_REQUIREMENTS.getloadedmodules.probes, ["probe.throttled_enumeration_presence"]);
  assert.deepEqual(TOOL_REQUIREMENTS.getrunnablescripts.capabilities, [["getrunnablescripts"]]);
  assert.equal(TOOL_REQUIREMENTS.getrunnablescripts.probes, undefined);
  assert.deepEqual(TOOL_REQUIREMENTS.compareinstances.capabilities, [["compareinstances"]]);
  assert.deepEqual(TOOL_REQUIREMENTS.compareinstances.probes, ["probe.cloneref_compareinstances"]);
  assert.deepEqual(TOOL_REQUIREMENTS.identifyexecutor.capabilities, [["identifyexecutor"]]);
  assert.deepEqual(TOOL_REQUIREMENTS.identifyexecutor.probes, ["probe.executor_identity"]);
  for (const n of ["http_request", "firesignal", "crypt_op", "getinstances", "compareinstances", "identifyexecutor"]) {
    assert.equal(evaluateTool(TOOL_REQUIREMENTS[n], { platform: "win32", clientPresent: false, present: null }).enabled, false, `${n} hidden pre-connect`);
  }
});

// G7: the 10 round2 *_typeof probe ids had no runner probe in probes.ts
// and are removed; entries stay capability-gated and enabled by presence.
test("G7: former *_typeof entries are probeless capability-gated", () => {
  for (const n of ["fpscap_get", "fpscap_set", "thread_identity_get", "thread_identity_set", "actors_list", "metatable_inspect", "hidden_props", "teleport_queue_read", "teleport_queue_clear", "script_provenance"]) {
    assert.equal(TOOL_REQUIREMENTS[n]?.probes, undefined, n);
    assert.equal(TOOL_REQUIREMENTS[n]?.requireProbePass, undefined, n);
    assert.ok((TOOL_REQUIREMENTS[n]?.capabilities?.length ?? 0) > 0, `${n} stays capability-gated`);
  }
  assert.equal(evaluateTool(TOOL_REQUIREMENTS.fpscap_get, { ...WIN_CLIENT, present: { getfpscap: "function" } }).enabled, true);
  assert.equal(evaluateTool(TOOL_REQUIREMENTS.fpscap_get, { ...WIN_CLIENT, present: {} }).enabled, false);
  // requireProbePass is set by no entry (dead path retained in evaluateTool).
  for (const req of Object.values(TOOL_REQUIREMENTS)) {
    assert.equal(req.requireProbePass, undefined, req.tool);
  }
});
