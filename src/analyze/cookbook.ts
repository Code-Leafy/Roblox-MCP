// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Cookbook: short, tool-accurate recipes for driving the Roblox MCP.
 *
 * Every `tools` entry must be a real registered tool name (guarded by
 * test/cookbook.test.ts, which reads src/tools.ts and fails on a name that no
 * regTool call registers). Luau snippets are plain client code: they run as-is
 * under an executor, use no invented APIs, and stay short enough to paste.
 *
 * `when` is the trigger sentence a model should match a user request against.
 * `notes` carries the honesty caveats (gated capabilities, what is lossy, what
 * needs a fallback) so a recipe never promises more than the bridge can do.
 *
 * This module is data only: no imports, no host access, no side effects.
 */

export interface CookbookEntry {
  /** Stable kebab-case id. Unique across COOKBOOK. */
  id: string;
  /** One-line human title. */
  title: string;
  /** When to reach for this recipe (intent matcher). */
  when: string;
  /** Registered MCP tool names used by the recipe, in call order. */
  tools: string[];
  /** Optional short client-valid Luau snippet. */
  luau?: string;
  /** Optional caveats / gating notes. */
  notes?: string[];
}

export const COOKBOOK: CookbookEntry[] = [
  {
    id: "drawing-esp-line",
    title: "Draw a live ESP line between two screen points",
    when: "The user wants an overlay line, box, or ESP marker drawn in the client without touching game instances.",
    tools: ["drawing_create", "drawing_update", "drawing_list", "drawing_remove"],
    luau: [
      'local line = Drawing.new("Line")',
      "line.From = Vector2.new(100, 100)",
      "line.To = Vector2.new(400, 300)",
      "line.Color = Color3.fromRGB(0, 255, 128)",
      "line.Thickness = 1",
      "line.Visible = true",
      "return line",
    ].join("\n"),
    notes: [
      "Gated on Drawing.new: absent executor support fails typed, never faked.",
      "drawing_create props From/To/Position/Size are [x, y] arrays (-> Vector2); [x, y, z] drops z.",
      "Call drawing_remove with the returned id when done; drawings are not garbage collected on their own.",
    ],
  },
  {
    id: "remote-fire-captured",
    title: "Replay a captured remote with schema-shaped args",
    when: "The user wants to fire a RemoteEvent the game already uses, ideally with arguments copied from real traffic.",
    tools: ["remote_shadow_start", "remote_shadow_events", "remote_schema", "remote_fire"],
    luau: [
      'local remotes = game:GetService("ReplicatedStorage"):WaitForChild("Remotes")',
      'local ev = remotes:FindFirstChild("PlaceholderEvent")',
      'if not ev then return { ok = false, error = "remote not found" } end',
      "ev:FireServer(1, \"placeholder\", {})",
      "return { ok = true, fired = ev:GetFullName() }",
    ].join("\n"),
    notes: [
      "Replace the placeholder argument list with the shape remote_schema reports; a wrong arity usually fails silently server-side.",
      "remote_fire with eventId replays path/args from a captured shadow event, so the schema is copied rather than guessed.",
      "Capturing needs the hook-free shadow taps first (remote_shadow_start, then drain remote_shadow_events).",
    ],
  },
  {
    id: "watch-property",
    title: "Watch a property change over time",
    when: "The user wants to know when a value changes (health, walkspeed, a GUI flag) rather than read it once.",
    tools: ["watch_start", "watch_events", "watch_stop", "instance_properties"],
    luau: [
      'local plr = game:GetService("Players").LocalPlayer',
      "local char = plr and plr.Character",
      'local hum = char and char:FindFirstChildOfClass("Humanoid")',
      'if not hum then return { ok = false, error = "no humanoid" } end',
      "return { ok = true, health = hum.Health, maxHealth = hum.MaxHealth, walkSpeed = hum.WalkSpeed }",
    ].join("\n"),
    notes: [
      "There is no instance_watch tool: the real API is the server-side WatcherEngine (watch_start type=property_change, path + property).",
      "watch_start polls on intervalMs and the first poll is the baseline, so changes appear from the second poll onward.",
      "For a one-shot read use instance_properties; for a custom condition use type=predicate with the Luau snippet as `code`.",
      "watch_events drains by sinceId; watch_stop clears the interval and discards in-flight polls.",
    ],
  },
  {
    id: "execute-with-verify",
    title: "Run client code and prove what it changed",
    when: "The user wants to execute Luau and see evidence of the resulting state, not just trust the return value.",
    tools: ["snapshot_take", "executor_execute", "snapshot_diff", "console_read"],
    luau: [
      'local players = game:GetService("Players")',
      "return {",
      "  ok = true,",
      "  playerCount = #players:GetPlayers(),",
      "  localName = players.LocalPlayer and players.LocalPlayer.Name,",
      "}",
    ].join("\n"),
    notes: [
      "Take the baseline snapshot before the mutation: snapshot_take caches it server-side and returns the id snapshot_diff needs.",
      "executor_execute preflight defaults to warn; preflight_=\"block\" refuses documented destructive patterns before dispatch.",
      "console_read afterwards catches runtime errors the return value would hide.",
    ],
  },
  {
    id: "decompile-read",
    title: "Read a script's source when only bytecode exists",
    when: "The user wants to understand a client script and the source is missing or stripped.",
    tools: ["script_list", "script_decompile", "script_outline", "bytecode_disasm"],
    notes: [
      "script_decompile needs decompile or getscriptbytecode in the executor's scan; without it the call fails typed instead of returning fake source.",
      "Repeated decompiles of the same client+target are served from the result cache (cache:\"hit\"), so re-reads are cheap.",
      "When decompilation is unavailable, bytecode_disasm shows constants and structure only: say so plainly, it is not source.",
      "script_outline accepts `source` directly and skips the client round-trip when the source is already in hand.",
    ],
  },
  {
    id: "orient-new-game",
    title: "Orient on an unfamiliar game",
    when: "The user just joined or connected to a game and wants the layout, remotes, and scripts before doing anything.",
    tools: ["game_dump", "game_profile_report", "script_outline", "game_notes_save"],
    luau: [
      "return {",
      "  placeId = game.PlaceId,",
      "  jobId = game.JobId,",
      "  placeVersion = game.PlaceVersion,",
      "}",
    ].join("\n"),
    notes: [
      "game_dump is the composite bundle (game_info, class_histogram, services_inventory, remote_list, optional harvest, profile report, coverage); live parts that fail degrade to caveats.",
      "game_profile_report is payload-only v1: it errors clearly when no profile is stored for the place, so run a dump/harvest first.",
      "Save durable findings with game_notes_save and read them back with game_notes_search instead of re-dumping every session.",
    ],
  },
  {
    id: "screenshot-eyes",
    title: "Look at the actual window",
    when: "The user asks what the screen shows, or a UI-driven flow needs visual confirmation the executor screenshot API cannot give.",
    tools: ["host_screenshot", "host_list_roblox", "screenshot_diff"],
    notes: [
      "host_screenshot captures the Roblox window as an MCP image (Windows only) and returns host_list_roblox results when no window is found.",
      "Prefer the client-side screenshot tool when the executor supports it; the host path is the workaround, not the default.",
      "screenshot_diff compares two captures so a visual change can be asserted instead of eyeballed.",
    ],
  },
  {
    id: "long-lived-loop",
    title: "Run a long-lived loop as a stoppable script session",
    when: "The user wants client code that keeps running across many tool calls (a watcher, poller, or ticker) and can be stopped and re-run cleanly.",
    tools: ["script_session_start", "script_session_list", "console_read", "genv_get", "script_session_stop"],
    luau: [
      "local sessions = getgenv().__ROBLOX_MCP_SESSIONS",
      'local flag = sessions and sessions["my-loop"]',
      "local ticks = 0",
      "while not (flag and flag.stop) do",
      "  ticks = ticks + 1",
      "  getgenv().myLoopTicks = ticks",
      '  print("my-loop tick", ticks)',
      "  task.wait(0.5)",
      "end",
      "return { ok = true, ticks = ticks }",
    ].join("\n"),
    notes: [
      "Start it with script_session_start{id = \"my-loop\"}: the loader publishes getgenv().__ROBLOX_MCP_SESSIONS[\"my-loop\"] = { stop = false } before spawning. Capture that flag table ONCE before the loop and poll the captured table (never re-lookup by id each iteration): on re-start the loader sets the OLD flag's stop = true, then publishes a NEW { stop = false } table under the same id, so a captured flag sees the stop while a re-lookup chases the new table and never stops. script_session_stop halts it cooperatively on its next pass. Always pass the explicit id: with the minted default id (session_<seq>) the chunk cannot know its key, the captured flag is nil, and the session is unstoppable.",
      "Spawn-and-return-immediately: script_session_start loadstrings + task.spawns the chunk and returns { id, ok } at once. Never block executor_execute on a loop; a blocking chunk holds the job until timeout and leaves a zombie thread.",
      "Log with print and read it back with console_read (the loader buffers client prints); read progress counters with genv_get instead of crafting a new execute snippet each iteration.",
      "Stop is cooperative, not a hard kill: Luau threads cannot be cancelled from outside, so the loop must check the captured flag (script_session_stop reports stopRequested, and running where coroutine.status is available). Gate: loadstring.",
      "Re-starting the same id replaces the running session (replaced: true): the loader flips the OLD captured flag to stop = true before publishing the new session's flag table, so the old loop exits on its next pass and the new chunk polls its own captured table - see the rerun-guard recipe.",
    ],
  },
  {
    id: "rerun-guard",
    title: "Stop the previous install before re-running a script",
    when: "The user wants to re-run or hot-fix a long-lived script, hook, or connection without stacking duplicate loops and handlers in the client.",
    tools: ["script_session_list", "script_session_stop", "genv_get", "genv_set", "script_session_start"],
    luau: [
      "local genv = getgenv()",
      "local prevStop = genv.myFeatureStop",
      'if type(prevStop) == "function" then pcall(prevStop) end',
      "local state = { running = true, ticks = 0 }",
      "genv.myFeatureState = state",
      "genv.myFeatureStop = function()",
      "  state.running = false",
      "end",
      "while state.running do",
      "  state.ticks = state.ticks + 1",
      "  task.wait(0.5)",
      "end",
      "return { ok = true, ticks = state.ticks }",
    ].join("\n"),
    notes: [
      "Marker convention: before installing, the chunk pcall-calls the stop function the previous install left in its own getgenv key, then publishes its own stop function under the same key. The new run takes over; the old loop exits on its next iteration.",
      "With sessions, prefer script_session_start replace semantics: re-using a running id sets its stop flag first and reports replaced: true. Check script_session_list first (and script_session_stop explicitly) so a replace is a decision, not an accident.",
      "genv_get/genv_set refuse loader-internal keys (__ROBLOX_MCP_* such as session stop flags, spy state, the teleport-queue shadow) with a typed error - use the session tools for those and your own keys for your markers, config, and counters.",
      "The same guard applies to connections and hooks installed by hand: disconnect or restore the previous install from its marker before installing again, or every re-run stacks another handler.",
    ],
  },
  {
    id: "hook-and-call-original",
    title: "Wrap a function and always call the retained original",
    when: "The user wants to observe or extend what a client function does by wrapping it, without breaking the original behavior or recursing into the wrapper.",
    tools: ["executor_selftest", "executor_execute", "hook_inventory", "console_read"],
    luau: [
      "if not (hookfunction and newcclosure and checkcaller) then",
      '  return { ok = false, error = "hookfunction/newcclosure/checkcaller not available" }',
      "end",
      "local function target(x)",
      "  return x + 1",
      "end",
      "local fired = 0",
      "local original",
      "local entry = { fired = 0 }",
      "local hooked = newcclosure(function(...)",
      "  if checkcaller() then",
      "    return original(...)",
      "  end",
      "  fired = fired + 1",
      "  entry.fired = fired",
      '  print("example-hook fired", fired)',
      "  return original(...)",
      "end)",
      "original = hookfunction(target, hooked)",
      "if original == nil then",
      '  return { ok = false, error = "hookfunction returned no original" }',
      "end",
      "local hooks = getgenv().__ROBLOX_MCP_HOOKS__ or {}",
      "getgenv().__ROBLOX_MCP_HOOKS__ = hooks",
      'hooks["example-hook"] = entry',
      "entry.restore = function()",
      "  if restorefunction then",
      "    return restorefunction(original)",
      "  end",
      "  return hookfunction(hooked, original)",
      "end",
      "return { ok = true, fired = fired, result = target(1) }",
    ].join("\n"),
    notes: [
      "No generic hook-install tool exists, by design: hook_inventory is reporting only. The wrapper itself is AI-authored Lua sent via executor_execute (or run under script_session_start for a long-lived install); this MCP never installs hooks on your behalf.",
      "Retain the original returned by hookfunction(target, hooked) and call that from the wrapper - never call target itself, or the wrapper recurses into itself. newcclosure wraps the Lua wrapper so C-called sites can invoke it; checkcaller() self-skips calls originating from your own executor code.",
      "Keep the original for restore: entry.restore tries restorefunction(original) first, else swaps back with hookfunction(hooked, original). Registering in getgenv().__ROBLOX_MCP_HOOKS__[id] = { restore = ..., fired = ... } is opt-in; hook_inventory then lists it next to the loader's own hooks and warns on __namecall conflicts.",
      "Shape only: target above is a placeholder local function. Point the same pattern at a real function deliberately (found via the find-the-handler recipe), and run executor_selftest{ deep: true } first - probe.hooks_liveness verifies hookfunction/newcclosure/restore on a dummy closure, report-only.",
    ],
  },
  {
    id: "find-the-handler",
    title: "Find a signal handler, inspect it, then author the fix",
    when: "The user wants to understand or change what a signal, event, or remote handler does, starting from the instance or remote where it fires.",
    tools: ["connections_of", "function_info", "function_protos", "script_decompile", "upvalues", "script_session_start"],
    luau: [
      "local sessions = getgenv().__ROBLOX_MCP_SESSIONS",
      'local flag = sessions and sessions["handler-fix"]',
      "while not (flag and flag.stop) do",
      "  -- Authored fix body goes here, shaped by the inspected handler.",
      "  task.wait(0.25)",
      "end",
      "return { ok = true, stopped = true }",
    ].join("\n"),
    notes: [
      "Exact order: connections_of lists the signal's connections and mints a functionHandle per connection; pass that handle to function_info (what/where/nparams/nups) and function_protos (child closures, each with its own handle), then script_decompile{ functionHandle } for source when the executor can decompile closures.",
      "script_decompile by closure is honest-or-error: many executors' decompile only accepts script instances, so a closure failure returns the typed loader error rather than fabricated source - fall back to function_constants/function_protos plus upvalues, which carry the logic's data even when source is unavailable.",
      "upvalues{ functionHandle } reads the closure's upvalue graph; functions nested inside it carry their own functionHandle, so a nested handler can be inspected the same way without re-searching. Inspection tools resolve the handle, never call the function.",
      "Handles are per-client loader state: a handle minted on one client (or evicted from the bounded store) fails typed on another instead of silently re-searching. Finish by authoring the change as Lua and running it under script_session_start{id = \"handler-fix\"} (snippet above; capture the session flag once before the loop - on re-start the loader flips the old flag to stop = true and publishes a new table, so re-looking-up by id would never see the stop, and the minted default id would leave the flag nil).",
    ],
  },
];

/** Look up one recipe by id; undefined when the id is unknown. */
export function findCookbookEntry(id: string): CookbookEntry | undefined {
  return COOKBOOK.find((e: CookbookEntry) => e.id === id);
}

/** All ids, in declaration order (handy for docs and guard tests). */
export function cookbookIds(): string[] {
  return COOKBOOK.map((e: CookbookEntry) => e.id);
}
