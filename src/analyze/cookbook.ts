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
      "drawing_create props From/To are [x, y] arrays (-> Vector2); [x, y, z] drops z. Position takes the same array form.",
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
];

/** Look up one recipe by id; undefined when the id is unknown. */
export function findCookbookEntry(id: string): CookbookEntry | undefined {
  return COOKBOOK.find((e: CookbookEntry) => e.id === id);
}

/** All ids, in declaration order (handy for docs and guard tests). */
export function cookbookIds(): string[] {
  return COOKBOOK.map((e: CookbookEntry) => e.id);
}
