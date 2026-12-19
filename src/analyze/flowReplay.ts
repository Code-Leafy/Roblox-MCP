// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Flow replay: turn a recorded remote-call flow into a runnable Luau script.
//
// Input contract matches the loader flow recorder (roblox/loader.lua, FLOW_BM):
//   { t?: number (ms), remote?: string (Instance:GetFullName(), "Service.A.B"),
//     method?: "FireServer" | "InvokeServer" | "FireClient" | "InvokeClient",
//     args?: unknown[] (each arg loader-serialized by serializeValue, depth 1) }
//
// serializeValue encodings decoded here (loader.lua:930-1024):
//   nil / boolean / number / string             -> plain Luau literals
//   plain table (array or object)               -> shallow literal, depth cap 2,
//                                                  depth overflow and cycles -> nil
//   { __instance = name, class, path }          -> __INSTANCE(class, name, path) placeholder (MB-40)
//   { __type = "Instance", path }               -> __INSTANCE(class, name, path) placeholder (MB-40)
//   { __type = "function" | ... }               -> nil + note "arg skipped: <type> not replayable"
//   { __type = "Vector3" | "Vector2" | "Color3" | "UDim2" | "UDim" | "Rect"
//               | "CFrame" | "EnumItem" | "Enum" | "BrickColor" }
//                                               -> matching Luau constructor
//   { __type = "table", cycle / truncated }     -> nil placeholder
//   { __type = "<anything else>", value }       -> nil + note "arg skipped: <type> not replayable"
//                                                  (e.g. "unserializable" from FLOW_BM.serializeArgs)
//
// Remote resolution: one cached local (_remote0, _remote1, ...) per distinct
// remote path, emitted once at the top of the script. First path segment is
// the DataModel service: known service -> game:GetService("Seg"), otherwise
// game.<seg> (or game["<seg>"] when not an identifier). Remaining segments
// chain with :WaitForChild("<seg>"). A single-segment non-service path is
// resolved from the game root via game:WaitForChild("<name>").
//
// Methods: FireServer / InvokeServer emit steps; FireClient / InvokeClient are
// server-side and emit a commented line, skipped++ and a note.
// Timing: deltaMs >= 50 between consecutive timed events emits
// task.wait(<seconds>) (capped at 5) before the step.
//
// Pure and defensive: never throws; garbage -> { code: "", steps: 0, skipped: 0, notes }.
// Erasable TypeScript only (no enums / namespaces / parameter properties).

// MB-40: one shared Instance placeholder renderer with remoteTemplate so the
// replay script and the template fireCode agree on __INSTANCE(class, name, path).
import { renderInstancePlaceholder } from "./remoteTemplate.js";

export interface FlowReplayResult {
  /** Generated Luau source, or "" when nothing could be replayed. */
  code: string;
  /** Emitted FireServer / InvokeServer steps. */
  steps: number;
  /** Events skipped (malformed, empty path, server-side methods, unknown method). */
  skipped: number;
  /** Diagnostic notes, deduplicated, in first-seen order. */
  notes: string[];
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Table nesting levels rendered before deeper tables collapse to nil. */
const MAX_TABLE_DEPTH = 2;
/** Largest task.wait() emitted, in seconds. */
const MAX_WAIT_SECONDS = 5;
/** Minimum delta between timed events that produces a task.wait() line. */
const MIN_WAIT_DELTA_MS = 50;

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const INTEGER_KEY_RE = /^(?:0|[1-9][0-9]*)$/;
const ENUM_FULL_RE = /^Enum\.[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/;
const ENUM_PAIR_RE = /^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/;

const REPLAY_METHODS = new Set(["FireServer", "InvokeServer", "FireClient", "InvokeClient"]);
const SERVER_SIDE_METHODS = new Set(["FireClient", "InvokeClient"]);

/** DataModel services resolved with game:GetService(<name>). */
const KNOWN_SERVICES = new Set<string>([
  "AppUpdateService",
  "AssetService",
  "AvatarEditorService",
  "Backpack",
  "BadgeService",
  "ChangeHistoryService",
  "Chat",
  "CollectionService",
  "ContentProvider",
  "ContextActionService",
  "DataStoreService",
  "Debris",
  "GroupService",
  "GuiService",
  "HapticService",
  "HttpService",
  "InsertService",
  "JCS",
  "KeyframeSequenceProvider",
  "Lighting",
  "LocalizationService",
  "LogService",
  "MarketplaceService",
  "MaterialService",
  "MemoryStoreService",
  "MessagingService",
  "NetworkClient",
  "NetworkServer",
  "PackageService",
  "PathfindingService",
  "PhysicsService",
  "Players",
  "PluginGuiService",
  "PolicyService",
  "ProximityPromptService",
  "ReplicatedFirst",
  "ReplicatedStorage",
  "RunService",
  "ScriptContext",
  "ScriptEditorService",
  "Selection",
  "ServerScriptService",
  "ServerStorage",
  "SharedTableRegistry",
  "SocialService",
  "SoundService",
  "StarterGui",
  "StarterPack",
  "StarterPlayer",
  "Stats",
  "StudioService",
  "Teams",
  "TeleportService",
  "TestService",
  "TextChatService",
  "TextService",
  "TweenService",
  "UserInputService",
  "VRService",
  "VoiceChatService",
  "Workspace",
]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type NoteSink = (note: string) => void;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Luau double-quoted string literal. */
function luaString(s: string): string {
  let out = '"';
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code < 32 || code === 127) out += "\\" + String(code).padStart(3, "0");
    else out += ch;
  }
  return out + '"';
}

/** Luau numeric literal (NaN / infinities get valid expression forms). */
function numLit(n: number): string {
  if (Number.isNaN(n)) return "(0/0)";
  if (n === Infinity) return "math.huge";
  if (n === -Infinity) return "-math.huge";
  if (Object.is(n, -0)) return "0";
  return String(n);
}

/** Coerce a tagged-field value to a finite number; garbage -> 0. */
function numOr0(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

/** Sanitise a tag string for a note. */
function noteTagName(tag: string): string {
  const cleaned = tag.replace(/[^A-Za-z0-9_]/g, "").slice(0, 32);
  return cleaned.length > 0 ? cleaned : "unserializable";
}

/**
 * MB-40: caveat emitted whenever an Instance argument is rendered as a
 * `__INSTANCE(...)` placeholder instead of a bare `nil` (so replay never
 * silently sends nil in place of the recorded instance).
 */
const NOTE_INSTANCE =
  "instance arg rendered as __INSTANCE placeholder (not a live Instance; define __INSTANCE before running)";

function renderEnumItem(obj: Record<string, unknown>, note: NoteSink): string {
  // serializeValue: { __type = "EnumItem", name = Name, value = tostring(v) }.
  // tostring(EnumItem) is "Enum.<Enum>.<Item>".
  const value = obj.value;
  if (typeof value === "string") {
    const full = value.trim();
    if (ENUM_FULL_RE.test(full)) return full;
    if (ENUM_PAIR_RE.test(full)) return "Enum." + full;
  }
  const name = obj.name;
  if (typeof name === "string") {
    const nm = name.trim();
    if (ENUM_FULL_RE.test(nm)) return nm;
    if (ENUM_PAIR_RE.test(nm)) return "Enum." + nm;
  }
  note("arg skipped: EnumItem not replayable");
  return "nil";
}

/**
 * Render a known serializeValue value-tag as its Luau constructor.
 * Returns null for unknown tags (caller emits nil + note).
 */
function renderTag(tag: string, obj: Record<string, unknown>, note: NoteSink): string | null {
  switch (tag) {
    case "Vector3":
      return `Vector3.new(${numLit(numOr0(obj.x))}, ${numLit(numOr0(obj.y))}, ${numLit(numOr0(obj.z))})`;
    case "Vector2":
      return `Vector2.new(${numLit(numOr0(obj.x))}, ${numLit(numOr0(obj.y))})`;
    case "Color3":
      return `Color3.new(${numLit(numOr0(obj.r))}, ${numLit(numOr0(obj.g))}, ${numLit(numOr0(obj.b))})`;
    case "UDim2":
      return `UDim2.new(${numLit(numOr0(obj.xScale))}, ${numLit(numOr0(obj.xOffset))}, ${numLit(numOr0(obj.yScale))}, ${numLit(numOr0(obj.yOffset))})`;
    case "UDim":
      return `UDim.new(${numLit(numOr0(obj.scale))}, ${numLit(numOr0(obj.offset))})`;
    case "Rect":
      return `Rect.new(${numLit(numOr0(obj.minX))}, ${numLit(numOr0(obj.minY))}, ${numLit(numOr0(obj.maxX))}, ${numLit(numOr0(obj.maxY))})`;
    case "BrickColor": {
      if (obj.number !== undefined && obj.number !== null) {
        return `BrickColor.new(${numLit(numOr0(obj.number))})`;
      }
      if (isRecord(obj.color)) {
        const inner = renderTag("Color3", obj.color, note);
        if (inner !== null) return `BrickColor.new(${inner})`;
      }
      note("arg skipped: BrickColor not replayable");
      return "nil";
    }
    case "CFrame": {
      const comps = obj.components;
      if (Array.isArray(comps) && comps.length >= 12) {
        const parts: string[] = [];
        for (let i = 0; i < 12; i++) {
          const n = comps[i];
          if (typeof n !== "number" || !Number.isFinite(n)) {
            note("arg skipped: CFrame not replayable");
            return "nil";
          }
          parts.push(numLit(n));
        }
        return `CFrame.new(${parts.join(", ")})`;
      }
      return `CFrame.new(${numLit(numOr0(obj.x))}, ${numLit(numOr0(obj.y))}, ${numLit(numOr0(obj.z))})`;
    }
    case "EnumItem":
    case "Enum":
      return renderEnumItem(obj, note);
    default:
      return null;
  }
}

/**
 * Render one decoded (JSON) serializeValue result as a Luau expression.
 * Depth cap: tables at depth >= MAX_TABLE_DEPTH become nil. Cycles (live JS
 * references or the loader's { __type = "table", cycle = true } marker)
 * become nil. Non-replayable tags become nil and push a note.
 */
function renderValue(value: unknown, depth: number, active: Set<object>, note: NoteSink): string {
  if (value === null || value === undefined) return "nil";
  const tv = typeof value;
  if (tv === "string") return luaString(value as string);
  if (tv === "number") return numLit(value as number);
  if (tv === "boolean") return value ? "true" : "false";
  if (tv === "bigint") return String(value);
  if (tv !== "object") {
    note(`arg skipped: ${noteTagName(tv)} not replayable`);
    return "nil";
  }

  const obj = value as Record<string, unknown>;
  if (!Array.isArray(obj)) {
    // serializeValue Instance form: { __instance = name, class, path } (MB-40: placeholder, never nil).
    if (Object.prototype.hasOwnProperty.call(obj, "__instance")) {
      note(NOTE_INSTANCE);
      return renderInstancePlaceholder(obj);
    }
    const rawTag = obj.__type;
    if (rawTag !== undefined) {
      if (typeof rawTag !== "string") {
        note("arg skipped: unserializable not replayable");
        return "nil";
      }
      if (rawTag === "Instance") {
        note(NOTE_INSTANCE);
        return renderInstancePlaceholder(obj);
      }
      if (rawTag === "table") {
        // { __type = "table", cycle = true } or { truncated = true, reason }.
        return "nil";
      }
      const rendered = renderTag(rawTag, obj, note);
      if (rendered !== null) return rendered;
      note(`arg skipped: ${noteTagName(rawTag)} not replayable`);
      return "nil";
    }
  }

  // Plain table / array.
  if (depth >= MAX_TABLE_DEPTH) return "nil";
  if (active.has(obj)) return "nil";
  active.add(obj);
  try {
    if (Array.isArray(obj)) {
      if (obj.length === 0) return "{}";
      const items: string[] = [];
      for (let i = 0; i < obj.length; i++) items.push(renderValue(obj[i], depth + 1, active, note));
      return `{ ${items.join(", ")} }`;
    }
    const keys = Object.keys(obj);
    if (keys.length === 0) return "{}";
    const entries: string[] = [];
    for (const key of keys) {
      const rendered = renderValue(obj[key], depth + 1, active, note);
      if (IDENT_RE.test(key)) entries.push(`${key} = ${rendered}`);
      else if (INTEGER_KEY_RE.test(key)) entries.push(`[${key}] = ${rendered}`);
      else entries.push(`[${luaString(key)}] = ${rendered}`);
    }
    return `{ ${entries.join(", ")} }`;
  } finally {
    active.delete(obj);
  }
}

/** Render the args array (or single non-array arg) as a comma-joined list. */
function renderArgs(args: unknown, note: NoteSink): string {
  if (args === undefined || args === null) return "";
  const active = new Set<object>();
  if (Array.isArray(args)) {
    const parts: string[] = [];
    for (let i = 0; i < args.length; i++) parts.push(renderValue(args[i], 0, active, note));
    return parts.join(", ");
  }
  return renderValue(args, 0, active, note);
}

/** Clean a remote path for use in code/comments: single line, trimmed. */
function cleanRemote(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\r\n]+/g, " ").trim();
  return cleaned.length > 0 ? cleaned : null;
}

/** Dot-path segments; drops empty segments and a leading "game" segment. */
function segmentsOf(remote: string): string[] {
  const segs: string[] = [];
  for (const part of remote.split(".")) {
    const t = part.trim();
    if (t.length > 0) segs.push(t);
  }
  if (segs.length > 0 && segs[0] === "game") segs.shift();
  return segs;
}

/** Build the finder expression for a remote path (without the `local _remoteN = `). */
function resolverExpr(segs: string[]): string {
  const first = segs[0] as string;
  let expr: string;
  if (segs.length === 1) {
    expr = KNOWN_SERVICES.has(first)
      ? `game:GetService(${luaString(first)})`
      : `game:WaitForChild(${luaString(first)})`;
  } else if (KNOWN_SERVICES.has(first)) {
    expr = `game:GetService(${luaString(first)})`;
  } else if (IDENT_RE.test(first)) {
    expr = `game.${first}`;
  } else {
    expr = `game[${luaString(first)}]`;
  }
  for (let i = 1; i < segs.length; i++) expr += `:WaitForChild(${luaString(segs[i] as string)})`;
  return expr;
}

/** Format a wait in seconds, 3-decimal precision, capped at MAX_WAIT_SECONDS. */
function formatSeconds(deltaMs: number): string {
  const secs = Math.min(deltaMs / 1000, MAX_WAIT_SECONDS);
  return String(Math.round(secs * 1000) / 1000);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

interface ParsedEvent {
  t: number | null;
  remote: string;
  method: string;
  args: unknown;
  index: number;
}

interface RemoteLocal {
  name: string;
  expr: string;
}

/**
 * Convert recorded flow events into a Luau replay script. Never throws.
 * Garbage input yields { code: "", steps: 0, skipped: 0, notes }.
 */
export function toReplayCode(events: unknown): FlowReplayResult {
  const notes: string[] = [];
  const noteSet = new Set<string>();
  const note: NoteSink = (n) => {
    const t = n.trim();
    if (t.length > 0 && !noteSet.has(t)) {
      noteSet.add(t);
      notes.push(t);
    }
  };

  try {
    if (!Array.isArray(events)) {
      note("events input is not an array; nothing to replay");
      return { code: "", steps: 0, skipped: 0, notes };
    }

    const parsed: ParsedEvent[] = [];
    let skipped = 0;

    for (let i = 0; i < events.length; i++) {
      const raw: unknown = events[i];
      if (!isRecord(raw)) {
        skipped++;
        note("event skipped: malformed event");
        continue;
      }
      const remote = cleanRemote(raw.remote);
      if (remote === null) {
        skipped++;
        note("event skipped: empty remote path");
        continue;
      }
      const segs = segmentsOf(remote);
      if (segs.length === 0) {
        skipped++;
        note("event skipped: remote path has no segments");
        continue;
      }
      const method = typeof raw.method === "string" ? raw.method.trim() : "";
      if (!REPLAY_METHODS.has(method)) {
        skipped++;
        note(`event skipped: unsupported method ${method.length > 0 ? luaString(method) : "(missing)"}`);
        continue;
      }
      const t = typeof raw.t === "number" && Number.isFinite(raw.t) ? raw.t : null;
      parsed.push({ t, remote, method, args: raw.args, index: i });
    }

    if (parsed.length === 0 && skipped === 0) {
      note("no events to replay");
      return { code: "", steps: 0, skipped: 0, notes };
    }

    // Sort by t ascending (stable) only when every event carries a timestamp;
    // otherwise keep the recorded order.
    const ordered = parsed.slice();
    if (ordered.length > 0 && ordered.every((e) => e.t !== null)) {
      ordered.sort((a, b) => (a.t as number) - (b.t as number) || a.index - b.index);
    }

    const remotes = new Map<string, RemoteLocal>();
    const remoteLocal = (remote: string, segs: string[]): RemoteLocal => {
      let hit = remotes.get(remote);
      if (!hit) {
        hit = { name: `_remote${remotes.size}`, expr: resolverExpr(segs) };
        remotes.set(remote, hit);
      }
      return hit;
    };

    const lines: string[] = [];
    let steps = 0;
    let invokeCount = 0;
    let lastT: number | null = null;

    for (const ev of ordered) {
      const deltaMs = ev.t !== null && lastT !== null ? ev.t - lastT : null;
      if (ev.t !== null) lastT = ev.t;

      const argText = renderArgs(ev.args, note);

      if (SERVER_SIDE_METHODS.has(ev.method)) {
        skipped++;
        note(`event skipped: ${ev.method} is a server-side method`);
        lines.push(`-- skipped ${ev.method} (server-side method): ${ev.remote}(${argText})`);
        continue;
      }

      const segs = segmentsOf(ev.remote);
      const local = remoteLocal(ev.remote, segs);

      if (deltaMs !== null && deltaMs >= MIN_WAIT_DELTA_MS) {
        lines.push(`task.wait(${formatSeconds(deltaMs)})`);
      }

      if (ev.method === "FireServer") {
        lines.push(`${local.name}:FireServer(${argText})`);
      } else {
        lines.push(`local _r${invokeCount} = ${local.name}:InvokeServer(${argText})`);
        invokeCount++;
      }
      steps++;
    }

    const header = [
      "-- Replay generated from a recorded remote-call flow.",
      "-- Arguments were captured at record time; values are snapshots, not live.",
      "-- Verify the target remotes still exist before running this script.",
    ];
    if (lines.some((l) => l.includes("__INSTANCE("))) {
      header.push(
        "-- __INSTANCE(class, name, path) marks recorded Instance arguments; define it before running.",
      );
    }

    const decls: string[] = [];
    for (const info of remotes.values()) decls.push(`local ${info.name} = ${info.expr}`);

    const blocks: string[] = [header.join("\n")];
    if (decls.length > 0) blocks.push(decls.join("\n"));
    if (lines.length > 0) blocks.push(lines.join("\n"));
    if (steps === 0) blocks.push("-- no replayable steps were emitted");

    return { code: blocks.join("\n\n"), steps, skipped, notes };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { code: "", steps: 0, skipped: 0, notes: [...notes, `internal error: ${msg}`] };
  }
}

export default toReplayCode;
