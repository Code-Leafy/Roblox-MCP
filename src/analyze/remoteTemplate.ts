// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Remote templates: group a recorded remote-call flow by (remote, method) and
// keep the latest call's arguments rendered as Luau, ready to paste.
//
// Input contract matches the loader flow recorder and src/analyze/flowReplay.ts:
//   { t?: number (ms), remote?: string, method?: string, args?: unknown[] }
//
// Argument encodings decoded here mirror flowReplay.ts (loader serializeValue):
//   plain nil / boolean / number / string        -> Luau literals
//   plain tables (array or object)               -> shallow literal, depth cap 2,
//                                                   cycles / depth overflow -> nil
//   { __instance = name, class, path }           -> __INSTANCE(class, name, path) placeholder
//   { __type = "Instance" | "table" | ... }      -> __INSTANCE(...) for Instance, nil for the rest
//                                                   (MB-40: an Instance argument never renders as a
//                                                   bare nil; the recorded class/name/path are kept)
//   { __type = "Vector3" | "Vector2" | "Color3" | "UDim2" | "UDim" | "Rect"
//               | "CFrame" | "EnumItem" | "Enum" | "BrickColor" }
//                                                -> matching Luau constructor
// flowReplay.ts does not export its decoder, so the renderer lives here and is
// exported for reuse (causalWatch.ts) instead of being copied again.
//
// Pure and defensive: never throws; garbage input yields [].

export interface RemoteTemplate {
  remote: string;
  method: string;
  /** Timestamp of the kept (latest) event, or null when it carried no usable t. */
  lastSeenMs: number | null;
  /** Latest captured args as plain JS values (deep copy, always an array). */
  args: unknown[];
  /** Luau literal argument list for `args`, capped at MAX_ARGS_LUAU. */
  argsLuau: string;
  /** `<sanitized last remote segment>:<method>(<argsLuau>)`. */
  fireCode: string;
  /** Number of recorded events in this remote+method group. */
  count: number;
}

/** Largest rendered `argsLuau`, including a trailing "...". */
export const MAX_ARGS_LUAU = 400;

/** Table nesting levels rendered before deeper tables collapse to nil. */
export const MAX_TABLE_DEPTH = 2;
/** Deep-copy depth cap for plain args (prevents runaway recursion). */
const MAX_PLAIN_DEPTH = 16;
/** Longest sanitized remote variable name. */
const MAX_VAR_NAME = 64;

// ---------------------------------------------------------------------------
// Per-call rendering controls (Wish 11)
// ---------------------------------------------------------------------------

/** Bounds for the per-call `depth` option. */
export const MIN_TABLE_DEPTH_LIMIT = 0;
export const MAX_DEPTH_LIMIT = 8;
/** Bounds for the per-call `maxArgs` (rendered argsLuau length) option. */
export const MIN_ARGS_LUAU_LIMIT = 1;
export const MAX_ARGS_LUAU_LIMIT = 8000;

/** Optional per-call overrides for buildRemoteTemplates (defaults: 2, 400). */
export interface RemoteTemplateOptions {
  /** Table nesting levels rendered before deeper tables collapse to nil (default 2, 0..8). */
  depth?: number;
  /** Largest rendered `argsLuau`/`fireCode` args text incl. trailing "..." (default 400, 1..8000). */
  maxArgs?: number;
}

/** Effective values after defaults + clamping, echoing what was requested. */
export interface EffectiveTemplateOptions {
  depth: number;
  maxArgs: number;
  depthRequested: number | null;
  maxArgsRequested: number | null;
  depthClamped: boolean;
  maxArgsClamped: boolean;
  depthDefaulted: boolean;
  maxArgsDefaulted: boolean;
}

/** Resolve per-call depth/maxArgs: missing -> defaults, out-of-range -> clamped. */
export function resolveTemplateOptions(options?: unknown): EffectiveTemplateOptions {
  const read = (key: "depth" | "maxArgs"): number | null => {
    try {
      if (!isRecord(options)) return null;
      const v = options[key];
      return typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : null;
    } catch {
      return null;
    }
  };
  const dReq = read("depth");
  const aReq = read("maxArgs");
  const dClamped = dReq !== null && (dReq < MIN_TABLE_DEPTH_LIMIT || dReq > MAX_DEPTH_LIMIT);
  const aClamped = aReq !== null && (aReq < MIN_ARGS_LUAU_LIMIT || aReq > MAX_ARGS_LUAU_LIMIT);
  const depth = dReq === null
    ? MAX_TABLE_DEPTH
    : Math.min(MAX_DEPTH_LIMIT, Math.max(MIN_TABLE_DEPTH_LIMIT, dReq));
  const maxArgs = aReq === null
    ? MAX_ARGS_LUAU
    : Math.min(MAX_ARGS_LUAU_LIMIT, Math.max(MIN_ARGS_LUAU_LIMIT, aReq));
  return {
    depth,
    maxArgs,
    depthRequested: dReq,
    maxArgsRequested: aReq,
    depthClamped: dClamped,
    maxArgsClamped: aClamped,
    depthDefaulted: dReq === null,
    maxArgsDefaulted: aReq === null,
  };
}

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const INTEGER_KEY_RE = /^(?:0|[1-9][0-9]*)$/;
const ENUM_FULL_RE = /^Enum\.[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/;
const ENUM_PAIR_RE = /^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/;

const LUA_KEYWORDS = new Set<string>([
  "and",
  "break",
  "do",
  "else",
  "elseif",
  "end",
  "false",
  "for",
  "function",
  "goto",
  "if",
  "in",
  "local",
  "nil",
  "not",
  "or",
  "repeat",
  "return",
  "then",
  "true",
  "until",
  "while",
]);

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compareStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function cleanName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const cleaned = v.replace(/[\r\n]+/g, " ").trim();
  return cleaned.length > 0 ? cleaned : null;
}

function readTime(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function capText(s: string, maxLength: number): string {
  const max = Number.isFinite(maxLength) ? Math.floor(maxLength) : MAX_ARGS_LUAU;
  if (max <= 0) return "";
  if (s.length <= max) return s;
  if (max <= 3) return s.slice(0, max);
  return s.slice(0, max - 3) + "...";
}

// ---------------------------------------------------------------------------
// Luau argument renderer (mirrors flowReplay.ts decode)
// ---------------------------------------------------------------------------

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

function renderEnumItem(obj: Record<string, unknown>): string {
  // serializeValue: { __type = "EnumItem", name = Name, value = tostring(v) }.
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
  return "nil";
}

/**
 * Render a known serializeValue value-tag as its Luau constructor.
 * Returns null for unknown tags (caller renders nil).
 */
function renderTag(tag: string, obj: Record<string, unknown>): string | null {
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
        const inner = renderTag("Color3", obj.color);
        if (inner !== null) return `BrickColor.new(${inner})`;
      }
      return "nil";
    }
    case "CFrame": {
      const comps = obj.components;
      if (Array.isArray(comps) && comps.length >= 12) {
        const parts: string[] = [];
        for (let i = 0; i < 12; i++) {
          const n = comps[i];
          if (typeof n !== "number" || !Number.isFinite(n)) return "nil";
          parts.push(numLit(n));
        }
        return `CFrame.new(${parts.join(", ")})`;
      }
      return `CFrame.new(${numLit(numOr0(obj.x))}, ${numLit(numOr0(obj.y))}, ${numLit(numOr0(obj.z))})`;
    }
    case "EnumItem":
    case "Enum":
      return renderEnumItem(obj);
    default:
      return null;
  }
}

/**
 * MB-40: Instance arguments (serializeValue `{ __instance = name, class, path }`
 * or `{ __type = "Instance", ... }`) render as a valid Luau call placeholder
 * `__INSTANCE("Class", "Name", "path")` carrying the recorded identity - never
 * a bare `nil`, so replaying the fireCode cannot silently send nil in place of
 * the recorded instance (and the replay error names the missing placeholder).
 */
export function renderInstancePlaceholder(obj: Record<string, unknown>): string {
  let cls = "Instance";
  let name = "";
  let path = "";
  if (typeof obj.class === "string" && obj.class.trim().length > 0) cls = obj.class.trim();
  if (typeof obj.name === "string" && obj.name.trim().length > 0) name = obj.name.trim();
  else if (typeof obj.__instance === "string" && obj.__instance.trim().length > 0) name = obj.__instance.trim();
  if (typeof obj.path === "string" && obj.path.trim().length > 0) path = obj.path.trim();
  return `__INSTANCE(${luaString(cls)}, ${luaString(name)}, ${luaString(path)})`;
}

/** Render one decoded serializeValue value as a Luau expression. */
function renderValue(value: unknown, depth: number, active: Set<object>, maxDepth: number = MAX_TABLE_DEPTH): string {
  if (value === null || value === undefined) return "nil";
  const tv = typeof value;
  if (tv === "string") return luaString(value as string);
  if (tv === "number") return numLit(value as number);
  if (tv === "boolean") return value ? "true" : "false";
  if (tv === "bigint") return String(value);
  if (tv !== "object") return "nil";

  const obj = value as Record<string, unknown>;
  if (!Array.isArray(obj)) {
    if (Object.prototype.hasOwnProperty.call(obj, "__instance")) return renderInstancePlaceholder(obj);
    const rawTag = obj.__type;
    if (rawTag !== undefined) {
      if (typeof rawTag !== "string") return "nil";
      if (rawTag === "Instance") return renderInstancePlaceholder(obj);
      if (rawTag === "table") return "nil";
      const rendered = renderTag(rawTag, obj);
      return rendered !== null ? rendered : "nil";
    }
  }

  if (depth >= maxDepth) return "nil";
  if (active.has(obj)) return "nil";
  active.add(obj);
  try {
    if (Array.isArray(obj)) {
      if (obj.length === 0) return "{}";
      const items: string[] = [];
      for (let i = 0; i < obj.length; i++) items.push(renderValue(obj[i], depth + 1, active, maxDepth));
      return `{ ${items.join(", ")} }`;
    }
    const keys = Object.keys(obj);
    if (keys.length === 0) return "{}";
    const entries: string[] = [];
    for (const key of keys) {
      const rendered = renderValue(obj[key], depth + 1, active, maxDepth);
      if (IDENT_RE.test(key)) entries.push(`${key} = ${rendered}`);
      else if (INTEGER_KEY_RE.test(key)) entries.push(`[${key}] = ${rendered}`);
      else entries.push(`[${luaString(key)}] = ${rendered}`);
    }
    return `{ ${entries.join(", ")} }`;
  } finally {
    active.delete(obj);
  }
}

/**
 * Render a recorded args value as a comma-joined Luau argument list, capped at
 * `maxLength` characters (default MAX_ARGS_LUAU). Mirrors flowReplay.ts:
 * missing/empty args -> "", single non-array arg -> one argument.
 * Optional `maxDepth` overrides the table nesting cap (default MAX_TABLE_DEPTH).
 */
export function renderArgsLuau(
  args: unknown,
  maxLength: number = MAX_ARGS_LUAU,
  maxDepth: number = MAX_TABLE_DEPTH,
): string {
  try {
    if (args === undefined || args === null) return "";
    const depthCap = typeof maxDepth === "number" && Number.isFinite(maxDepth)
      ? Math.max(MIN_TABLE_DEPTH_LIMIT, Math.floor(maxDepth))
      : MAX_TABLE_DEPTH;
    const active = new Set<object>();
    let text: string;
    if (Array.isArray(args)) {
      const parts: string[] = [];
      for (let i = 0; i < args.length; i++) parts.push(renderValue(args[i], 0, active, depthCap));
      text = parts.join(", ");
    } else {
      text = renderValue(args, 0, active, depthCap);
    }
    return capText(text, maxLength);
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// Plain-value copy
// ---------------------------------------------------------------------------

function clonePlain(value: unknown, depth: number, active: Set<object>): unknown {
  if (value === null || value === undefined) return value;
  const tv = typeof value;
  if (tv === "string" || tv === "number" || tv === "boolean" || tv === "bigint") return value;
  if (tv !== "object") return null; // functions / symbols are not plain values
  if (depth >= MAX_PLAIN_DEPTH) return null;
  const obj = value as object;
  if (active.has(obj)) return null;
  active.add(obj);
  try {
    if (Array.isArray(obj)) {
      const out: unknown[] = [];
      for (let i = 0; i < obj.length; i++) out.push(clonePlain(obj[i], depth + 1, active));
      return out;
    }
    const out: Record<string, unknown> = {};
    const record = obj as Record<string, unknown>;
    for (const key of Object.keys(record)) out[key] = clonePlain(record[key], depth + 1, active);
    return out;
  } finally {
    active.delete(obj);
  }
}

/** Normalize a recorded args value to a fresh, cycle-free plain array. */
function plainArgs(args: unknown): unknown[] {
  if (args === undefined || args === null) return [];
  const active = new Set<object>();
  if (Array.isArray(args)) {
    const out: unknown[] = [];
    for (let i = 0; i < args.length; i++) out.push(clonePlain(args[i], 0, active));
    return out;
  }
  return [clonePlain(args, 0, active)];
}

// ---------------------------------------------------------------------------
// Template building
// ---------------------------------------------------------------------------

interface Group {
  remote: string;
  method: string;
  count: number;
  hasLatest: boolean;
  latestT: number | null;
  latestIndex: number;
  latestArgs: unknown[];
}

/**
 * Latest-event rule: compare by numeric t when both carry one (higher wins,
 * tie -> later array index); a timed event beats an untimed one; among untimed
 * events the last in the array wins.
 */
function isNewer(candT: number | null, candIndex: number, g: Group): boolean {
  if (!g.hasLatest) return true;
  if (candT !== null && g.latestT !== null) {
    if (candT !== g.latestT) return candT > g.latestT;
    return candIndex > g.latestIndex;
  }
  if (candT !== null) return true;
  if (g.latestT !== null) return false;
  return candIndex > g.latestIndex;
}

function lastSegment(remote: string): string {
  const parts = remote
    .split(".")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  return parts.length > 0 ? (parts[parts.length - 1] as string) : remote;
}

/** Sanitize a remote's last path segment into a Luau variable identifier. */
export function sanitizeVarName(segment: string, fallback: string = "remote"): string {
  let name = segment.replace(/[^A-Za-z0-9_]/g, "_");
  if (name.length === 0) name = fallback;
  if (/^[0-9]/.test(name)) name = "_" + name;
  if (LUA_KEYWORDS.has(name)) name = "_" + name;
  return name.slice(0, MAX_VAR_NAME);
}

/**
 * Group recorded flow events by remote+method, keeping the latest event's args
 * and counting occurrences. Sorted by remote then method. Never throws.
 * Optional `options.depth`/`options.maxArgs` override the internal table-depth
 * and args-text caps for this call only (defaults unchanged: 2 / 400).
 */
export function buildRemoteTemplates(events: unknown, options?: RemoteTemplateOptions): RemoteTemplate[] {
  try {
    if (!Array.isArray(events)) return [];
    const eff = resolveTemplateOptions(options);
    const groups = new Map<string, Group>();

    for (let i = 0; i < events.length; i++) {
      try {
        const raw: unknown = events[i];
        if (!isRecord(raw)) continue;
        const remote = cleanName(raw.remote);
        const method = cleanName(raw.method);
        if (remote === null || method === null) continue;
        const t = readTime(raw.t);

        const key = `${remote}\u0000${method}`;
        let g = groups.get(key);
        if (g === undefined) {
          g = {
            remote,
            method,
            count: 0,
            hasLatest: false,
            latestT: null,
            latestIndex: -1,
            latestArgs: [],
          };
          groups.set(key, g);
        }

        const newer = isNewer(t, i, g);
        const candidateArgs = newer ? plainArgs(raw.args) : null;
        g.count += 1;
        if (newer && candidateArgs !== null) {
          g.hasLatest = true;
          g.latestT = t;
          g.latestIndex = i;
          g.latestArgs = candidateArgs;
        }
      } catch {
        continue;
      }
    }

    const templates: RemoteTemplate[] = [];
    for (const g of groups.values()) {
      const argsLuau = renderArgsLuau(g.latestArgs, eff.maxArgs, eff.depth);
      const varName = sanitizeVarName(lastSegment(g.remote));
      templates.push({
        remote: g.remote,
        method: g.method,
        lastSeenMs: g.hasLatest ? g.latestT : null,
        args: g.latestArgs,
        argsLuau,
        fireCode: `${varName}:${g.method}(${argsLuau})`,
        count: g.count,
      });
    }

    templates.sort((a, b) => compareStr(a.remote, b.remote) || compareStr(a.method, b.method));
    return templates;
  } catch {
    return [];
  }
}

/**
 * Case-insensitive substring match over template remotes. An exact remote match
 * (case-insensitive) wins over any substring match; otherwise the first
 * matching template in the given order is returned.
 */
export function findTemplate(
  templates: readonly RemoteTemplate[],
  remoteSubstring: string,
): RemoteTemplate | undefined {
  if (!Array.isArray(templates)) return undefined;
  if (typeof remoteSubstring !== "string") return undefined;
  const query = remoteSubstring.trim().toLowerCase();
  if (query.length === 0) return undefined;

  let fallback: RemoteTemplate | undefined;
  for (const entry of templates) {
    const raw: unknown = entry;
    if (!isRecord(raw)) continue;
    const remote = typeof raw.remote === "string" ? raw.remote : "";
    if (remote.length === 0) continue;
    const lower = remote.toLowerCase();
    if (lower === query) return entry;
    if (fallback === undefined && lower.includes(query)) fallback = entry;
  }
  return fallback;
}
