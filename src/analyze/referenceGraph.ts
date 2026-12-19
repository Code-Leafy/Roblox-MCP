// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Reference graph over harvested Luau script sources: remote call sites,
// require edges, and an optional join against learned remote schemas.
//
// Pure: no I/O, no timers, no Roblox API access. Input is plain
// { path, source } pairs (e.g. from the script corpus) and, optionally,
// RemoteSchemaLike objects (src/multi/remoteSchema.ts output shape).
//
// Extraction is regex-scan based, not a parser:
// - Strings and comments are masked first (same length, newlines preserved),
//   so a `:FireServer(` inside a string or comment is never a call, and
//   parentheses inside strings never disturb argument splitting.
// - For each `:<Method>(` match the callee expression is recovered by walking
//   backwards over identifier/dotted text and balanced [...] / (...) groups;
//   remoteName is the last identifier segment (`x["BuyItem"]` -> "BuyItem").
// - Arguments are split on top-level commas, respecting nested (){}[] and
//   quotes, then shallow-classified: "string" | "number" | "boolean" | "nil" |
//   "table" | "expr".
// - Line numbers are 1-based. At most 500 calls per script are kept.
//
// buildReferenceGraph caps stored callers per remote at 50 (DEFAULT
// MAX_CALLERS_PER_REMOTE) and lists the capped remote names in
// summary().truncatedRemotes. All stored lists are sorted deterministically by
// (script, line, method / target).
//
// Garbage in, empty out: non-string sources, non-array scripts and malformed
// schema entries are ignored; nothing in this module throws on weird input.
// Erasable TypeScript only (no enums / namespaces / parameter properties).

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

/** One harvested script: its corpus path plus full source text. */
export interface RefScriptInput {
  path: string;
  source: string;
}

/** Remote method names recognised on call sites. */
export type RemoteMethod = "FireServer" | "InvokeServer" | "FireClient" | "InvokeClient";

/** One `callee:Method(args...)` call site. */
export interface RemoteCallSite {
  script: string;
  /** 1-based line of the call. */
  line: number;
  method: RemoteMethod;
  /** Expression before `:` (trimmed), e.g. "game.ReplicatedStorage.Remotes.BuyItem". */
  callee: string;
  /** Last identifier segment of callee, e.g. "BuyItem". */
  remoteName: string;
  argCount: number;
  /** Shallow per-argument classification, parallel to the arguments. */
  argTypes: string[];
  /** Attached when a matching schema was supplied (copy of schema.argTypes). */
  schemaArgTypes?: string[];
  /**
   * True when the callee is a bare identifier declared `local` in the same
   * script and its declaration does not look remote-derived (MB-24). Such calls
   * stay in `byScript` but are kept out of `byRemote` so they are not ranked as
   * remotes (`loaded:FireServer()` etc.).
   */
  localCallee?: boolean;
  /** "low" for local-variable callees (MB-24); absent/"normal" otherwise. */
  confidence?: "low" | "normal";
}

/** How a require target was written. */
export type RequireTargetKind = "path" | "string" | "assetId" | "unknown";

/** One `require(...)` edge. */
export interface RequireEdge {
  script: string;
  /** 1-based line of the require call. */
  line: number;
  /** String literal value, path text, asset id text, or raw expression. */
  target: string;
  targetKind: RequireTargetKind;
}

/** Structural subset of a learned RemoteSchema used for the join. */
export interface RemoteSchemaLike {
  remotePath?: string;
  name?: string;
  argTypes?: string[];
}

/** Per-script extraction result. */
export interface ScriptReferenceEntry {
  calls: RemoteCallSite[];
  requires: RequireEdge[];
}

/** Aggregate counts for a built graph. */
export interface ReferenceGraphSummary {
  /** Distinct script paths in the graph. */
  scripts: number;
  /** Total call sites extracted (before the per-remote storage cap). */
  remoteCalls: number;
  /** Remote names with at least one stored caller. */
  distinctRemotes: number;
  /** Total require edges. */
  requires: number;
  /** Remote names whose caller list was cut at the per-remote cap (sorted). */
  truncatedRemotes: string[];
  /**
   * Call sites whose callee is a bare local variable (not remote-derived) and
   * which were therefore excluded from `distinctRemotes`/byRemote (MB-24).
   * Still counted in `remoteCalls` and kept in `byScript`.
   */
  localCalleeCalls: number;
  /** Local-variable callee names excluded from the remote ranking (sorted). */
  excludedLocalCallees: string[];
}

/** Built graph with query helpers. */
export interface ReferenceGraph {
  /** remoteName -> call sites, sorted by (script, line), capped per remote. */
  byRemote: Map<string, RemoteCallSite[]>;
  /** script path -> { calls, requires }, both sorted. */
  byScript: Map<string, ScriptReferenceEntry>;
  /** Require edges whose target equals `target` exactly, sorted. */
  requirersOf(target: string): RequireEdge[];
  summary(): ReferenceGraphSummary;
  /**
   * Most-called remotes (local-variable callees already excluded), sorted by
   * calls desc then name; capped at `limit` (default 10). Additive: mirrors
   * the tool-level topRemotes ranking so the local filter applies everywhere.
   */
  topRemotes(limit?: number): Array<{ name: string; calls: number }>;
  /**
   * Honest caveat for a remote query that found no call sites (MB-24): null
   * when the remote is present in `byRemote`, otherwise a sentence noting the
   * corpus is partial (absence is not proof) and whether the name only
   * appeared as a local-variable callee.
   */
  missCaveat(name: string): string | null;
}

export interface BuildReferenceGraphInput {
  scripts?: RefScriptInput[];
  schemas?: RemoteSchemaLike[];
  /** Stored callers kept per remote (default 50). */
  maxCallersPerRemote?: number;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Calls kept per script during extraction. */
export const MAX_CALLS_PER_SCRIPT = 500;
/** Default callers stored per remote in a built graph. */
export const MAX_CALLERS_PER_REMOTE = 50;
/** Longest raw require expression kept as an "unknown" target. */
const MAX_TARGET_CHARS = 200;

const REMOTE_METHODS: readonly RemoteMethod[] = ["FireServer", "InvokeServer", "FireClient", "InvokeClient"];
const CALL_RE = /:\s*(FireServer|InvokeServer|FireClient|InvokeClient)\s*\(/g;
const REQUIRE_RE = /\brequire\s*\(/g;

// ---------------------------------------------------------------------------
// Small helpers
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
 * Handles `--` comments, `--[==[` long comments, `[[` / `[==[` long strings,
 * and quoted strings with backslash escapes. Unterminated constructs mask to
 * end of input/line instead of throwing.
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

/** Index of the matching close bracket for masked[openIdx], or -1. */
function findClose(masked: string, openIdx: number, open: string, close: string): number {
  let depth = 0;
  for (let i = openIdx; i < masked.length; i++) {
    const c = masked[i];
    if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Split [start, end) on top-level commas; returns trimmed original-text args. */
function splitArgs(original: string, masked: string, start: number, end: number): string[] {
  const args: string[] = [];
  let depth = 0;
  let segStart = start;
  for (let i = start; i < end; i++) {
    const c = masked[i];
    if (c === "(" || c === "{" || c === "[") depth++;
    else if (c === ")" || c === "}" || c === "]") depth = Math.max(0, depth - 1);
    else if (c === "," && depth === 0) {
      args.push(original.slice(segStart, i).trim());
      segStart = i + 1;
    }
  }
  args.push(original.slice(segStart, end).trim());
  return args.filter((a) => a.length > 0);
}

/** Shallow classification of one raw argument expression. */
export function classifyArg(raw: string): string {
  const text = raw.trim();
  if (text.length === 0) return "expr";
  const first = text[0] as string;
  if (first === '"' || first === "'") return "string";
  if (first === "[") {
    // Long string [[...]] / [==[...]==] vs. a table-index expression.
    if (/^\[=*\[/.test(text)) return "string";
    return "expr";
  }
  if (first === "{") return "table";
  if (text === "true" || text === "false") return "boolean";
  if (text === "nil") return "nil";
  if (/^[-+]?(?:\d|\.\d)/.test(text) || /^[-+]?0[xXbB]/.test(text)) return "number";
  return "expr";
}

/** Walk back from a colon to recover the callee expression text and start index. */
function calleeBefore(source: string, colonIdx: number): { text: string; start: number } {
  let i = colonIdx - 1;
  while (i >= 0 && /\s/.test(source[i] as string)) i--;
  const end = i + 1;
  for (;;) {
    if (i < 0) break;
    const c = source[i] as string;
    if (/[A-Za-z0-9_.]/.test(c)) {
      i--;
      continue;
    }
    if (c === "]" || c === ")") {
      const open = c === "]" ? "[" : "(";
      let depth = 0;
      let j = i;
      for (; j >= 0; j--) {
        const cj = source[j];
        if (cj === c) depth++;
        else if (cj === open) {
          depth--;
          if (depth === 0) break;
        }
      }
      if (j < 0) break;
      i = j - 1;
      continue;
    }
    break;
  }
  return { text: source.slice(i + 1, end).trim(), start: i + 1 };
}

/** Last identifier segment of a callee, unwrapping a trailing ["Name"] index. */
function lastSegment(callee: string): string {
  const parts = callee.split(".");
  const seg = parts[parts.length - 1] ?? "";
  const idx = /\[\s*["']?([^"'\]\s]+)["']?\s*\]\s*$/.exec(seg);
  if (idx) return idx[1] as string;
  return seg;
}

/** Decode a simple quoted string literal; null when the text is not one. */
function stringLiteralValue(raw: string): string | null {
  const t = raw.trim();
  if (t.length >= 2 && (t[0] === '"' || t[0] === "'")) {
    const quote = t[0];
    let out = "";
    for (let i = 1; i < t.length; i++) {
      const c = t[i] as string;
      if (c === "\\") {
        const e = t[i + 1];
        if (e === undefined) break;
        if (e === "n") out += "\n";
        else if (e === "t") out += "\t";
        else if (e === "r") out += "\r";
        else out += e;
        i++;
        continue;
      }
      if (c === quote) return out;
      out += c;
    }
    return out;
  }
  const long = /^\[(=*)\[([\s\S]*?)\]\1\]$/.exec(t);
  if (long) return long[2] as string;
  return null;
}

// ---------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------

/**
 * Extract remote call sites from one script source. Never throws: a
 * non-string source or malformed input yields []. At most
 * MAX_CALLS_PER_SCRIPT calls are returned, in source order.
 */
export function extractRemoteCalls(source: string, scriptPath: string): RemoteCallSite[] {
  if (typeof source !== "string" || source.length === 0) return [];
  const script = typeof scriptPath === "string" ? scriptPath : "";
  const masked = maskSource(source);
  const starts = lineStartsOf(source);
  const calls: RemoteCallSite[] = [];
  CALL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CALL_RE.exec(masked)) !== null) {
    if (calls.length >= MAX_CALLS_PER_SCRIPT) break;
    const method = m[1] as RemoteMethod;
    if (!REMOTE_METHODS.includes(method)) continue;
    const colonIdx = m.index;
    const openIdx = m.index + m[0].length - 1;
    const calleeInfo = calleeBefore(source, colonIdx);
    // Skip method definitions: `function x:FireServer(...)`.
    if (/\bfunction\s+$/.test(masked.slice(Math.max(0, calleeInfo.start - 30), calleeInfo.start))) continue;
    const callee = calleeInfo.text;
    const closeIdx = findClose(masked, openIdx, "(", ")");
    const argEnd = closeIdx >= 0 ? closeIdx : masked.length;
    const args = splitArgs(source, masked, openIdx + 1, argEnd);
    const argTypes = args.map(classifyArg);
    calls.push({
      script,
      line: lineOf(starts, colonIdx),
      method,
      callee,
      remoteName: lastSegment(callee),
      argCount: args.length,
      argTypes,
    });
    if (closeIdx >= 0) CALL_RE.lastIndex = closeIdx + 1;
  }
  return calls;
}

/** True when the raw require argument looks like a dotted/indexed path. */
function looksLikePath(text: string): boolean {
  const t = text.trim();
  if (t.length === 0) return false;
  if (!/^[A-Za-z_][A-Za-z0-9_]*/.test(t)) return false;
  // A bare identifier is an ambiguous variable reference, not a path: require
  // at least one member access or index segment to call it a path.
  return /^[A-Za-z_][A-Za-z0-9_]*(?:\s*[.:]\s*[A-Za-z0-9_]+|\s*\[[^\]]*\])+$/.test(t);
}

/**
 * Extract require edges from one script source. Quoted targets become
 * targetKind "string" (decoded value), numbers "assetId", dotted/indexed
 * expressions "path", anything else "unknown". Never throws.
 */
export function extractRequires(source: string, scriptPath: string): RequireEdge[] {
  if (typeof source !== "string" || source.length === 0) return [];
  const script = typeof scriptPath === "string" ? scriptPath : "";
  const masked = maskSource(source);
  const starts = lineStartsOf(source);
  const edges: RequireEdge[] = [];
  REQUIRE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = REQUIRE_RE.exec(masked)) !== null) {
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findClose(masked, openIdx, "(", ")");
    const argEnd = closeIdx >= 0 ? closeIdx : masked.length;
    const argText = source.slice(openIdx + 1, argEnd).trim();
    const line = lineOf(starts, m.index);
    if (closeIdx >= 0) REQUIRE_RE.lastIndex = closeIdx + 1;
    if (argText.length === 0) continue;
    const literal = stringLiteralValue(argText);
    let edge: RequireEdge;
    if (literal !== null) {
      edge = { script, line, target: literal, targetKind: "string" };
    } else if (/^[-+]?(?:\d|\.\d)/.test(argText) || /^[-+]?0[xXbB]/.test(argText)) {
      edge = { script, line, target: argText, targetKind: "assetId" };
    } else if (looksLikePath(argText)) {
      edge = { script, line, target: argText, targetKind: "path" };
    } else {
      edge = {
        script,
        line,
        target: argText.length > MAX_TARGET_CHARS ? argText.slice(0, MAX_TARGET_CHARS) : argText,
        targetKind: "unknown",
      };
    }
    edges.push(edge);
  }
  return edges;
}

// ---------------------------------------------------------------------------
// Graph building
// ---------------------------------------------------------------------------

function compareCalls(a: RemoteCallSite, b: RemoteCallSite): number {
  return cmpStr(a.script, b.script) || a.line - b.line || cmpStr(a.method, b.method) || cmpStr(a.callee, b.callee);
}

function compareRequires(a: RequireEdge, b: RequireEdge): number {
  return cmpStr(a.script, b.script) || a.line - b.line || cmpStr(a.target, b.target);
}

/** True when a schema refers to the same remote as a call site. */
function schemaMatches(schema: RemoteSchemaLike, call: RemoteCallSite): boolean {
  const name = typeof schema.name === "string" ? schema.name.trim() : "";
  if (name.length > 0 && name === call.remoteName) return true;
  const remotePath = typeof schema.remotePath === "string" ? schema.remotePath.trim() : "";
  if (remotePath.length === 0) return false;
  const lastPathSeg = remotePath.split(".").pop() ?? "";
  if (lastPathSeg === call.remoteName) return true;
  if (call.callee.endsWith(remotePath)) return true;
  const normCallee = call.callee.replace(/^game\./, "");
  const normPath = remotePath.replace(/^game\./, "");
  return normCallee.endsWith(normPath);
}

function readSchemaArgTypes(schema: RemoteSchemaLike): string[] | null {
  const raw = schema.argTypes;
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  for (const v of raw) out.push(typeof v === "string" ? v : String(v));
  return out;
}

// ---------------------------------------------------------------------------
// MB-24: local-variable callee detection
// ---------------------------------------------------------------------------

/** RHS markers that mean a `local x = ...` still likely holds a real remote. */
const REMOTEISH_RHS_RE = /remote|WaitForChild|ReplicatedStorage|ReplicatedFirst|FindFirstChild|GetService/i;

interface LocalDeclarations {
  /** Every identifier declared `local` in the script. */
  locals: Set<string>;
  /** Locals whose declaration expression looks remote-derived (kept in ranking). */
  remoteish: Set<string>;
}

/** Text of the initializer after a local declaration, up to the statement end. */
function rhsSnippet(after: string): string {
  let end = after.indexOf("\n");
  if (end < 0) end = after.length;
  let text = after.slice(0, Math.min(end, 400));
  for (let k = 0; k < 2; k += 1) {
    const trimmed = text.replace(/\s+$/, "");
    if (!/[=,([{.:+]$/.test(trimmed)) break;
    const nextNl = after.indexOf("\n", end + 1);
    const stop = nextNl < 0 ? after.length : nextNl;
    text += after.slice(end, Math.min(stop, end + 400));
    end = stop;
    if (text.length > 800) break;
  }
  return text;
}

/** Collect `local` declarations and whether their initializer looks remote-derived. */
function collectLocalDeclarations(source: string): LocalDeclarations {
  const masked = maskSource(source);
  const locals = new Set<string>();
  const remoteish = new Set<string>();
  let m: RegExpExecArray | null;
  const fnRe = /\blocal\s+function\s+([A-Za-z_][A-Za-z0-9_]*)/g;
  while ((m = fnRe.exec(masked)) !== null) locals.add(m[1] as string);
  const declRe = /\blocal\s+([A-Za-z_][A-Za-z0-9_]*(?:\s*,\s*[A-Za-z_][A-Za-z0-9_]*)*)/g;
  while ((m = declRe.exec(masked)) !== null) {
    const after = masked.slice(m.index + m[0].length);
    if (/^\s*function\b/.test(after)) continue; // `local function f` handled above
    const names = (m[1] as string).split(",").map((s) => s.trim()).filter((s) => s.length > 0);
    const looksRemote = REMOTEISH_RHS_RE.test(rhsSnippet(after));
    for (const name of names) {
      locals.add(name);
      if (looksRemote) remoteish.add(name);
    }
  }
  return { locals, remoteish };
}

/**
 * Build a reference graph from harvested scripts, optionally joining learned
 * remote schemas onto matching call sites. Garbage input yields an empty graph;
 * never throws.
 */
export function buildReferenceGraph(input?: BuildReferenceGraphInput): ReferenceGraph {
  const opts: BuildReferenceGraphInput = isRecord(input as unknown) ? (input as BuildReferenceGraphInput) : {};
  const capRaw = opts.maxCallersPerRemote;
  const maxCallers =
    typeof capRaw === "number" && Number.isFinite(capRaw) && capRaw >= 1 ? Math.floor(capRaw) : MAX_CALLERS_PER_REMOTE;

  const byRemote = new Map<string, RemoteCallSite[]>();
  const byScript = new Map<string, ScriptReferenceEntry>();
  const truncated = new Set<string>();
  const excludedLocalNames = new Set<string>();
  let totalCalls = 0;
  let totalRequires = 0;
  let localCalleeCalls = 0;

  const schemas: RemoteSchemaLike[] = [];
  if (Array.isArray(opts.schemas)) {
    for (const s of opts.schemas) {
      if (isRecord(s as unknown)) schemas.push(s as RemoteSchemaLike);
    }
  }

  const scripts = Array.isArray(opts.scripts) ? opts.scripts : [];
  for (const raw of scripts) {
    if (!isRecord(raw as unknown)) continue;
    const entry = raw as unknown as RefScriptInput;
    if (typeof entry.path !== "string") continue;
    const source = typeof entry.source === "string" ? entry.source : "";
    const calls = extractRemoteCalls(source, entry.path);
    const requires = extractRequires(source, entry.path);
    const localDecls = collectLocalDeclarations(source);
    totalCalls += calls.length;
    totalRequires += requires.length;

    for (const call of calls) {
      for (const schema of schemas) {
        if (!schemaMatches(schema, call)) continue;
        const argTypes = readSchemaArgTypes(schema);
        if (argTypes !== null) call.schemaArgTypes = argTypes;
        break; // first matching schema wins
      }
      if (call.remoteName.length === 0) continue;
      // MB-24: a bare-identifier callee declared `local` in this script whose
      // initializer is not remote-derived is a local variable (loaded, Clicked,
      // FilterString, IsNewPlayer), not a remote. Flag it low-confidence and
      // keep it out of byRemote so it is not ranked as a remote.
      const bareCallee = /^[A-Za-z_][A-Za-z0-9_]*$/.test(call.callee);
      if (bareCallee && localDecls.locals.has(call.callee) && !localDecls.remoteish.has(call.callee)) {
        call.localCallee = true;
        call.confidence = "low";
        localCalleeCalls += 1;
        excludedLocalNames.add(call.remoteName);
        continue;
      }
      let list = byRemote.get(call.remoteName);
      if (!list) {
        list = [];
        byRemote.set(call.remoteName, list);
      }
      if (list.length >= maxCallers) {
        truncated.add(call.remoteName);
        continue;
      }
      list.push(call);
    }

    let scriptEntry = byScript.get(entry.path);
    if (!scriptEntry) {
      scriptEntry = { calls: [], requires: [] };
      byScript.set(entry.path, scriptEntry);
    }
    scriptEntry.calls.push(...calls);
    scriptEntry.requires.push(...requires);
  }

  for (const list of byRemote.values()) list.sort(compareCalls);
  const allRequires: RequireEdge[] = [];
  for (const entry of byScript.values()) {
    entry.calls.sort(compareCalls);
    entry.requires.sort(compareRequires);
    allRequires.push(...entry.requires);
  }
  allRequires.sort(compareRequires);

  const graph: ReferenceGraph = {
    byRemote,
    byScript,
    requirersOf(target: string): RequireEdge[] {
      if (typeof target !== "string" || target.length === 0) return [];
      return allRequires.filter((e) => e.target === target);
    },
    summary(): ReferenceGraphSummary {
      return {
        scripts: byScript.size,
        remoteCalls: totalCalls,
        distinctRemotes: byRemote.size,
        requires: totalRequires,
        truncatedRemotes: Array.from(truncated).sort(cmpStr),
        localCalleeCalls,
        excludedLocalCallees: Array.from(excludedLocalNames).sort(cmpStr),
      };
    },
    topRemotes(limit: number = 10): Array<{ name: string; calls: number }> {
      const cap = typeof limit === "number" && Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : 10;
      return [...byRemote.entries()]
        .map(([name, callList]) => ({ name, calls: callList.length }))
        .sort((a, b) => b.calls - a.calls || cmpStr(a.name, b.name))
        .slice(0, cap);
    },
    missCaveat(name: string): string | null {
      if (typeof name !== "string" || name.length === 0) return null;
      if (byRemote.has(name)) return null;
      const base = `no call sites for remote "${name}" in the harvested corpus (${byScript.size} script(s), ${byRemote.size} distinct remote name(s) observed)`;
      const partial = "the corpus is partial (harvest listing caps and per-script extraction caps apply), so absence is not proof the remote does not exist";
      if (excludedLocalNames.has(name)) {
        return `${base}; "${name}" only appeared as a local-variable callee (low confidence, not a path-qualified remote); ${partial}`;
      }
      return `${base}; ${partial}`;
    },
  };
  return graph;
}

// ---------------------------------------------------------------------------
// Query helpers
// ---------------------------------------------------------------------------

/** Call sites for an exact remote name, sorted; [] when absent. */
export function queryRemote(graph: ReferenceGraph, name: string): RemoteCallSite[] {
  if (!graph || typeof name !== "string") return [];
  const hit = graph.byRemote.get(name);
  return hit ? hit.slice() : [];
}

/** Calls and requires for one script path; empty entry when absent. */
export function queryScript(graph: ReferenceGraph, path: string): ScriptReferenceEntry {
  if (graph && typeof path === "string") {
    const hit = graph.byScript.get(path);
    if (hit) return { calls: hit.calls.slice(), requires: hit.requires.slice() };
  }
  return { calls: [], requires: [] };
}

/**
 * All require edges, or only those whose target contains
 * `targetNameSubstring` (case-insensitive). Sorted by (script, line, target).
 */
export function queryRequires(graph: ReferenceGraph, targetNameSubstring?: string): RequireEdge[] {
  if (!graph) return [];
  const edges: RequireEdge[] = [];
  for (const entry of graph.byScript.values()) edges.push(...entry.requires);
  edges.sort(compareRequires);
  if (typeof targetNameSubstring !== "string" || targetNameSubstring.length === 0) return edges;
  const needle = targetNameSubstring.toLowerCase();
  return edges.filter((e) => e.target.toLowerCase().includes(needle));
}

export default buildReferenceGraph;
