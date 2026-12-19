// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Function definition / call-site graph over harvested Luau sources.
//
// Pure: no I/O, no timers, no Roblox API access. Input is plain
// { path, source } pairs (e.g. from the script corpus), mirroring
// src/analyze/referenceGraph.ts conventions (masking, caps, deterministic
// (script, line) sorting, garbage-in-empty-out, erasable TS only).
//
// Extraction is regex-scan based, not a parser:
// - Strings and comments are masked first with the same maskSource approach
//   as referenceGraph (same length, newlines preserved: `--` line comments,
//   `--[==[` long comments, `[[`/`[==[` long strings, quoted strings with
//   escapes), so a `foo(` inside a string/comment is never a def or call.
// - Function defs are line-based on the masked source, first def per line:
//   `local function NAME(` -> "local"; `function NAME(` -> "global";
//   `function obj:NAME(` and `function obj.NAME(` -> "method" (dotted
//   function definition on an object; stored name is the last segment);
//   `obj.NAME = function(` -> "field" (last segment); `NAME = function(`
//   -> "global", or "local" when written `local NAME = function(`.
//   At most MAX_FUNCTION_DEFS_PER_SCRIPT (200) defs per script.
// - Call sites are dotted/colon chains ending in `(`: bare `NAME(`,
//   `obj:NAME(` and `obj.NAME(`. `callee` is always the final identifier
//   segment; `receiver` is the textual chain before the final `.`/`:` when
//   present (spaces normalised away). Complex receivers (call/index results
//   such as `f():M(` or `t[1]:M(`) lose their receiver and record only the
//   bare final name. Keywords and builtins are excluded (see sets below),
//   as is the `NAME(` of a definition itself. At most
//   MAX_CALL_SITES_PER_SCRIPT (300) calls per script.
//
// Name resolution is by NAME ONLY (heuristic): a call to `foo` is grouped
// with every def named `foo` across scripts, regardless of scope, receiver,
// or which table held the value. Same-name defs are grouped in defsByName,
// never silently merged beyond that grouping, and no attempt is made to
// resolve locals/shadowing/upvalues. Treat results as a search index, not
// a sound call graph.
//
// Garbage in, empty out: non-string sources, non-array scripts and malformed
// entries are ignored; nothing in this module throws on weird input.

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

/** One harvested script: its corpus path plus full source text. */
export interface CallScriptInput {
  path: string;
  source: string;
}

/** How a function definition was written. */
export type FunctionDefKind = "local" | "global" | "method" | "field";

/** One function definition. `name` is the final identifier segment. */
export interface FunctionDef {
  name: string;
  script: string;
  /** 1-based line of the definition. */
  line: number;
  kind: FunctionDefKind;
}

/** One `NAME(` / `obj:NAME(` / `obj.NAME(` call site. */
export interface CallSite {
  /** Final identifier segment called, e.g. "BuyItem" for `shop:BuyItem(`. */
  callee: string;
  script: string;
  /** 1-based line of the call. */
  line: number;
  /** Textual receiver chain before the final `.`/`:`; absent for bare calls. */
  receiver?: string;
}

/** Aggregate counts for a built graph. */
export interface CallGraphSummary {
  scripts: number;
  functions: number;
  callSites: number;
  distinctCallees: number;
}

/** Result of queryFunction: defs of that name plus every caller of it. */
export interface FunctionQuery {
  defs: FunctionDef[];
  callers: CallSite[];
}

/** Built graph with query helpers. All lists sorted by (script, line, ...). */
export interface CallGraph {
  /** function name -> defs with that name (name-only grouping). Fresh record. */
  defsByName: Record<string, FunctionDef[]>;
  /** Call sites whose callee equals `name`, sorted; [] when absent. */
  callersOf(name: string): CallSite[];
  /** Call sites made *from* `scriptPath`, sorted; [] when absent. */
  calleesOf(scriptPath: string): CallSite[];
  /** Defs defined in `scriptPath`, sorted; [] when absent. */
  defsIn(scriptPath: string): FunctionDef[];
  /** { defs, callers } for `name`, or undefined when neither exists. */
  queryFunction(name: string): FunctionQuery | undefined;
  summary(): CallGraphSummary;
}

export interface BuildCallGraphInput {
  scripts?: CallScriptInput[];
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Function defs kept per script during extraction. */
export const MAX_FUNCTION_DEFS_PER_SCRIPT = 200;
/** Call sites kept per script during extraction. */
export const MAX_CALL_SITES_PER_SCRIPT = 300;

const IDENT = "[A-Za-z_][A-Za-z0-9_]*";
const CHAIN = `${IDENT}(?:\\s*[.:]\\s*${IDENT})*`;

const KEYWORDS: ReadonlySet<string> = new Set([
  "if", "for", "while", "function", "return", "and", "or", "not", "in",
  "do", "then", "else", "end", "repeat", "until",
]);

const BARE_BUILTINS: ReadonlySet<string> = new Set([
  "print", "warn", "pcall", "xpcall", "select", "ipairs", "pairs", "next",
  "tostring", "tonumber", "type", "typeof", "setmetatable", "getmetatable",
  "rawget", "rawset", "require", "assert", "error",
]);

/** Roots whose every member call is a builtin/namespace call. */
const BUILTIN_ROOTS: ReadonlySet<string> = new Set([
  "task", "math", "string", "table", "Enum",
]);

/** Final-segment member names that are constructor/builtin calls. */
const BUILTIN_MEMBERS: ReadonlySet<string> = new Set([
  "new", "New", "clone", "Clone",
]);

const LOCAL_FUNCTION_RE = new RegExp(`\\blocal\\s+function\\s+(${IDENT})\\s*\\(`);
const FUNCTION_CHAIN_RE = new RegExp(`\\bfunction\\s+(${CHAIN})\\s*\\(`);
const DOTTED_ASSIGN_RE = new RegExp(
  `\\b(${IDENT}(?:\\s*\\.\\s*${IDENT})+)\\s*=\\s*function\\s*\\(`,
);
const BARE_ASSIGN_RE = new RegExp(
  `\\b(local\\s+)?(${IDENT})\\s*=\\s*function\\s*\\(`,
);
const CALL_CHAIN_RE = new RegExp(`${CHAIN}\\s*\\(`, "g");

// ---------------------------------------------------------------------------
// Small helpers (mirroring referenceGraph)
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function lineStartsOf(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return starts;
}

function lineOf(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((starts[mid] as number) <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

/**
 * Replace strings and comments with spaces, preserving length and newlines.
 * Identical approach to referenceGraph.maskSource: `--` comments,
 * `--[==[` long comments, `[[` / `[==[` long strings, quoted strings with
 * backslash escapes. Unterminated constructs mask to end of input/line.
 */
function maskSource(src: string): string {
  const n = src.length;
  const out = src.split("");
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to && k < n; k++) {
      const c = out[k] as string;
      if (c !== "\n" && c !== "\r") out[k] = " ";
    }
  };
  let i = 0;
  while (i < n) {
    const c = src[i] as string;
    if (c === "-" && src[i + 1] === "-") {
      let j = i + 2;
      let level = -1;
      if (src[j] === "[") {
        let k = j + 1;
        let eq = 0;
        while (src[k] === "=") {
          eq++;
          k++;
        }
        if (src[k] === "[") {
          level = eq;
          j = k;
        }
      }
      if (level >= 0) {
        const close = "]" + "=".repeat(level) + "]";
        const end = src.indexOf(close, j + 1);
        const stop = end < 0 ? n : end + close.length;
        blank(i, stop);
        i = stop;
      } else {
        let k = i;
        while (k < n && src[k] !== "\n") k++;
        blank(i, k);
        i = k;
      }
      continue;
    }
    if (c === "[") {
      let k = i + 1;
      let eq = 0;
      while (src[k] === "=") {
        eq++;
        k++;
      }
      if (src[k] === "[") {
        const close = "]" + "=".repeat(eq) + "]";
        const end = src.indexOf(close, k + 1);
        const stop = end < 0 ? n : end + close.length;
        blank(i, stop);
        i = stop;
        continue;
      }
    }
    if (c === '"' || c === "'") {
      const quote = c;
      let k = i + 1;
      while (k < n) {
        const ch = src[k] as string;
        if (ch === "\\") {
          k += 2;
          continue;
        }
        if (ch === quote) {
          k++;
          break;
        }
        if (ch === "\n") break;
        k++;
      }
      blank(i, Math.min(k, n));
      i = k;
      continue;
    }
    i++;
  }
  return out.join("");
}

/** Split a dotted/colon chain into its identifiers (separators dropped). */
function chainParts(chain: string): string[] {
  return chain
    .split(/\s*[.:]\s*/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

function normaliseChain(chain: string): string {
  return chain.replace(/\s+/g, "");
}

// ---------------------------------------------------------------------------
// Function-def extraction
// ---------------------------------------------------------------------------

interface DefMatch {
  name: string;
  kind: FunctionDefKind;
  /** Offset of the definition's `(` within the masked source. */
  parenOffset: number;
}

/** First (and only) def match on one masked line, or null. */
function defOnLine(line: string, lineStart: number): DefMatch | null {
  let m: RegExpExecArray | null;
  m = LOCAL_FUNCTION_RE.exec(line);
  if (m) {
    const name = m[1] as string;
    if (!KEYWORDS.has(name)) {
      return { name, kind: "local", parenOffset: lineStart + m.index + m[0].length - 1 };
    }
  }
  m = FUNCTION_CHAIN_RE.exec(line);
  if (m) {
    const parts = chainParts(m[1] as string);
    const name = parts[parts.length - 1] ?? "";
    if (name && !KEYWORDS.has(name)) {
      const kind: FunctionDefKind = parts.length > 1 ? "method" : "global";
      return { name, kind, parenOffset: lineStart + m.index + m[0].length - 1 };
    }
  }
  m = DOTTED_ASSIGN_RE.exec(line);
  if (m) {
    const parts = chainParts(m[1] as string);
    const name = parts[parts.length - 1] ?? "";
    if (name && !KEYWORDS.has(name)) {
      return { name, kind: "field", parenOffset: lineStart + m.index + m[0].length - 1 };
    }
  }
  m = BARE_ASSIGN_RE.exec(line);
  if (m) {
    const name = m[2] as string;
    if (!KEYWORDS.has(name)) {
      const kind: FunctionDefKind = m[1] !== undefined ? "local" : "global";
      return { name, kind, parenOffset: lineStart + m.index + m[0].length - 1 };
    }
  }
  return null;
}

/** Offsets of every definition `(` in the masked source (for call exclusion). */
function defParenOffsets(masked: string): Set<number> {
  const out = new Set<number>();
  const lines = masked.split("\n");
  let start = 0;
  for (const line of lines) {
    const hit = defOnLine(line, start);
    if (hit) out.add(hit.parenOffset);
    start += line.length + 1;
  }
  return out;
}

/**
 * Extract function definitions from one script. Line-based, first def per
 * masked line; at most MAX_FUNCTION_DEFS_PER_SCRIPT, in source order.
 * Never throws: a non-string source yields [].
 */
export function extractFunctionDefs(source: string, scriptPath: string): FunctionDef[] {
  if (typeof source !== "string" || source.length === 0) return [];
  const script = typeof scriptPath === "string" ? scriptPath : "";
  const masked = maskSource(source);
  const defs: FunctionDef[] = [];
  const lines = masked.split("\n");
  let start = 0;
  for (let idx = 0; idx < lines.length; idx++) {
    if (defs.length >= MAX_FUNCTION_DEFS_PER_SCRIPT) break;
    const hit = defOnLine(lines[idx] as string, start);
    if (hit) {
      defs.push({ name: hit.name, script, line: idx + 1, kind: hit.kind });
    }
    start += (lines[idx] as string).length + 1;
  }
  return defs;
}

// ---------------------------------------------------------------------------
// Call extraction
// ---------------------------------------------------------------------------

/**
 * Extract call sites from one script: bare `NAME(`, `obj:NAME(` and
 * `obj.NAME(` (receiver = textual chain before the final separator).
 * Keywords, bare builtins, builtin roots (task/math/string/table/Enum),
 * builtin members (new/clone) and definition lines' own `NAME(` are
 * excluded. At most MAX_CALL_SITES_PER_SCRIPT, in source order.
 * Never throws: a non-string source yields [].
 */
export function extractCalls(source: string, scriptPath: string): CallSite[] {
  if (typeof source !== "string" || source.length === 0) return [];
  const script = typeof scriptPath === "string" ? scriptPath : "";
  const masked = maskSource(source);
  const starts = lineStartsOf(masked);
  const defParens = defParenOffsets(masked);
  const calls: CallSite[] = [];
  CALL_CHAIN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CALL_CHAIN_RE.exec(masked)) !== null) {
    if (calls.length >= MAX_CALL_SITES_PER_SCRIPT) break;
    const openIdx = m.index + m[0].length - 1;
    if (defParens.has(openIdx)) continue;
    // Strip the trailing '(' and surrounding space, then split the chain.
    const chainText = m[0].slice(0, m[0].lastIndexOf("("));
    const parts = chainParts(chainText);
    if (parts.length === 0) continue;
    const callee = parts[parts.length - 1] as string;
    if (KEYWORDS.has(callee)) continue;
    let receiver: string | undefined;
    if (parts.length > 1) {
      const sepRe = /\s*[.:]\s*/g;
      let lastSep = -1;
      let sm: RegExpExecArray | null;
      while ((sm = sepRe.exec(chainText)) !== null) lastSep = sm.index;
      receiver =
        lastSep >= 0
          ? normaliseChain(chainText.slice(0, lastSep))
          : normaliseChain(parts.slice(0, -1).join("."));
    }
    const root = parts[0] as string;
    if (receiver === undefined) {
      if (BARE_BUILTINS.has(callee)) continue;
    } else {
      if (BUILTIN_ROOTS.has(root)) continue;
      if (BUILTIN_MEMBERS.has(callee)) continue;
      // Instance.new / Vector3.new / CFrame.new / Color3.new / UDim2.new
      // are covered by the BUILTIN_MEMBERS check above.
      if (KEYWORDS.has(root)) continue;
    }
    const site: CallSite = { callee, script, line: lineOf(starts, m.index) };
    if (receiver !== undefined) site.receiver = receiver;
    calls.push(site);
  }
  return calls;
}

// ---------------------------------------------------------------------------
// Graph building
// ---------------------------------------------------------------------------

function compareDefs(a: FunctionDef, b: FunctionDef): number {
  return cmpStr(a.script, b.script) || a.line - b.line || cmpStr(a.name, b.name) || cmpStr(a.kind, b.kind);
}

function compareCalls(a: CallSite, b: CallSite): number {
  return (
    cmpStr(a.script, b.script) ||
    a.line - b.line ||
    cmpStr(a.callee, b.callee) ||
    cmpStr(a.receiver ?? "", b.receiver ?? "")
  );
}

/**
 * Build a name-based call graph from harvested scripts. Garbage input
 * yields an empty graph; never throws. Resolution is by NAME ONLY (see
 * header): same-name defs/calls group together across scripts.
 */
export function buildCallGraph(input?: BuildCallGraphInput): CallGraph {
  const opts: BuildCallGraphInput = isRecord(input as unknown)
    ? (input as BuildCallGraphInput)
    : {};
  const scripts = Array.isArray(opts.scripts) ? opts.scripts : [];

  const defsByName: Record<string, FunctionDef[]> = {};
  const defsByScript = new Map<string, FunctionDef[]>();
  const callsByCallee = new Map<string, CallSite[]>();
  const callsByScript = new Map<string, CallSite[]>();
  let totalDefs = 0;
  let totalCalls = 0;

  for (const raw of scripts) {
    if (!isRecord(raw as unknown)) continue;
    const entry = raw as unknown as CallScriptInput;
    if (typeof entry.path !== "string") continue;
    const source = typeof entry.source === "string" ? entry.source : "";

    const defs = extractFunctionDefs(source, entry.path);
    const calls = extractCalls(source, entry.path);
    totalDefs += defs.length;
    totalCalls += calls.length;

    let scriptDefs = defsByScript.get(entry.path);
    if (!scriptDefs) {
      scriptDefs = [];
      defsByScript.set(entry.path, scriptDefs);
    }
    scriptDefs.push(...defs);
    for (const def of defs) {
      const list = defsByName[def.name] ?? (defsByName[def.name] = []);
      list.push(def);
    }

    let scriptCalls = callsByScript.get(entry.path);
    if (!scriptCalls) {
      scriptCalls = [];
      callsByScript.set(entry.path, scriptCalls);
    }
    scriptCalls.push(...calls);
    for (const call of calls) {
      const list = callsByCallee.get(call.callee) ?? [];
      list.push(call);
      callsByCallee.set(call.callee, list);
    }
  }

  for (const list of Object.values(defsByName)) list.sort(compareDefs);
  for (const list of defsByScript.values()) list.sort(compareDefs);
  for (const list of callsByCallee.values()) list.sort(compareCalls);
  for (const list of callsByScript.values()) list.sort(compareCalls);

  const graph: CallGraph = {
    defsByName,
    callersOf(name: string): CallSite[] {
      if (typeof name !== "string" || name.length === 0) return [];
      const hit = callsByCallee.get(name);
      return hit ? hit.slice() : [];
    },
    calleesOf(scriptPath: string): CallSite[] {
      if (typeof scriptPath !== "string") return [];
      const hit = callsByScript.get(scriptPath);
      return hit ? hit.slice() : [];
    },
    defsIn(scriptPath: string): FunctionDef[] {
      if (typeof scriptPath !== "string") return [];
      const hit = defsByScript.get(scriptPath);
      return hit ? hit.slice() : [];
    },
    queryFunction(name: string): FunctionQuery | undefined {
      if (typeof name !== "string" || name.length === 0) return undefined;
      const defs = defsByName[name];
      const callers = callsByCallee.get(name);
      if (!defs && !callers) return undefined;
      return {
        defs: defs ? defs.slice() : [],
        callers: callers ? callers.slice() : [],
      };
    },
    summary(): CallGraphSummary {
      return {
        scripts: defsByScript.size,
        functions: totalDefs,
        callSites: totalCalls,
        distinctCallees: callsByCallee.size,
      };
    },
  };
  return graph;
}

export default buildCallGraph;
