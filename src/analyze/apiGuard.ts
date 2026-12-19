// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Catalog-aware API typo guard over Luau source.
//
// Pure and standalone (wiring into any preflight helper is a later step):
// imports the curated catalog from apiCatalog.ts, never mutates it, does no
// I/O, and never throws - garbage in, [] out.
//
// Heuristics (deliberately conservative, false positives near zero):
// - Strings and comments are masked first with the same-length/newline-
//   preserving approach as callGraph.maskSource, so a fake call inside a
//   string or comment is never scanned. A parallel comment-only mask keeps
//   string literals readable at the same offsets for GetService("...") /
//   Instance.new("...") tracking (events are located in the fully masked
//   text, so a fake in a comment/string cannot create an event).
// - Candidates: `:NAME(` method calls and `.NAME` followed by `(` or a
//   lone `=` (property assignment). Function-definition parens are excluded.
// - Receiver class resolution, in order: (a) tracked var assigned from
//   `:GetService("Class")` or `Instance.new("Class")` (plus simple copies /
//   `game.Class` / `workspace` assignments); (b) literal `game.<Service>`
//   chains and inline `game:GetService("Class")` receivers; (c) a lone var
//   whose name matches a catalog class exactly or ends with a class name
//   (case-insensitive, longest match, e.g. tweenService -> TweenService).
//   A var explicitly assigned a table/function literal shadows (c) and
//   suppresses warnings entirely.
// - A warning is emitted ONLY when the member is not in the resolved
//   class AND (it exists verbatim on another catalog class - suggestion
//   "X (exists on Y)" - OR it is within Levenshtein distance 2 of a member
//   of the resolved class). Inherited Instance members are treated as
//   valid on every non-datatype class, so the Instance catalog entry is the
//   de-facto whitelist for all Instance inheritance: it must stay complete
//   (see the policy note in apiCatalog.ts). Constructors (`new`, `GetService`)
//   never warn.
// - Unknown receiver: warn only when the name is Levenshtein distance 1
//   from some catalog member and is not a declared local/parameter or a
//   Lua/Roblox builtin. A name that exists verbatim anywhere in the catalog
//   passes, so a complete Instance entry also keeps unknown-receiver
//   warnings quiet on real Instance API (e.g. GetAttributes).
// - Warnings are deduped by (line, name) and capped at 20.

import { API_CATALOG, lookupClass, lookupMember } from "./apiCatalog.js";

export interface ApiWarning {
  line: number;
  name: string;
  receiverClass?: string;
  suggestion?: string;
  message: string;
}

const MAX_WARNINGS = 20;

/** Classes that are datatypes, not Instances (no Instance inheritance). */
const DATATYPE_CLASSES = new Set(["CFrame", "Vector3", "UDim2", "Color3", "Enum"]);

const BUILTIN_NAMES = new Set([
  "print", "warn", "pairs", "ipairs", "next", "tostring", "tonumber", "type",
  "typeof", "select", "unpack", "pcall", "xpcall", "error", "assert",
  "setmetatable", "getmetatable", "rawget", "rawset", "rawequal", "rawlen",
  "require", "tick", "wait", "spawn", "delay", "self", "script", "game",
  "workspace", "plugin", "shared", "_G", "_VERSION", "gcinfo",
]);

/**
 * Luau standard-library receivers (MB-42). Members called on these are Luau
 * stdlib surface, not Roblox API: `os.exit(0)`, `os.date("*t")`, `string.split`,
 * `table.clone`, `task.wait` etc. must never emit a near-miss typo warning
 * (previously `os.date` warned "'date' looks like 'Rate'"). The match is on the
 * receiver's final identifier segment only, so `foo.date(...)` on a non-stdlib
 * receiver still warns - genuine near-misses are preserved.
 */
const LUAU_STD_LIBS = new Set([
  "os", "string", "table", "math", "utf8", "coroutine", "bit32", "buffer",
  "debug", "task", "vector", "rawequal", "rawget", "rawset", "rawlen",
]);

const INSTANCE_MEMBER_LOWER = new Set<string>(
  (lookupClass("Instance")?.members ?? []).map((m) => m.member.toLowerCase()),
);

/** member-name (lowercase) -> first catalog home, in catalog order. */
const MEMBER_HOME = new Map<string, { className: string; member: string }>();
const ALL_MEMBERS: { className: string; member: string; lower: string }[] = [];
for (const entry of API_CATALOG) {
  for (const m of entry.members) {
    const lower = m.member.toLowerCase();
    ALL_MEMBERS.push({ className: entry.className, member: m.member, lower });
    if (!MEMBER_HOME.has(lower)) {
      MEMBER_HOME.set(lower, { className: entry.className, member: m.member });
    }
  }
}

/** Class names longest-first, for unambiguous suffix resolution. */
const CLASS_NAMES_BY_LENGTH = API_CATALOG.map((e) => e.className).sort(
  (a, b) => b.length - a.length,
);

/** Levenshtein distance (case-insensitive), early-out above `maxDist`. */
function lev(aRaw: string, bRaw: string, maxDist: number): number {
  const a = aRaw.toLowerCase();
  const b = bRaw.toLowerCase();
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;
  let prev: number[] = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur: number[] = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const v = Math.min((prev[j] as number) + 1, (cur[j - 1] as number) + 1, (prev[j - 1] as number) + cost);
      cur.push(v);
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > maxDist) return maxDist + 1;
    prev = cur;
  }
  return prev[b.length] as number;
}

/**
 * Mask comments (both outputs) and strings (fully masked output only),
 * preserving length and newlines - mirror of callGraph.maskSource.
 */
function maskBoth(src: string): { masked: string; commentMasked: string } {
  const n = src.length;
  const masked = src.split("");
  const commentMasked = src.split("");
  const blank = (out: string[], from: number, to: number): void => {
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
        while (src[k] === "=") { eq++; k++; }
        if (src[k] === "[") { level = eq; j = k; }
      }
      if (level >= 0) {
        const close = "]" + "=".repeat(level) + "]";
        const end = src.indexOf(close, j + 1);
        const stop = end < 0 ? n : end + close.length;
        blank(masked, i, stop);
        blank(commentMasked, i, stop);
        i = stop;
      } else {
        let k = i;
        while (k < n && src[k] !== "\n") k++;
        blank(masked, i, k);
        blank(commentMasked, i, k);
        i = k;
      }
      continue;
    }
    if (c === "[") {
      let k = i + 1;
      let eq = 0;
      while (src[k] === "=") { eq++; k++; }
      if (src[k] === "[") {
        const close = "]" + "=".repeat(eq) + "]";
        const end = src.indexOf(close, k + 1);
        const stop = end < 0 ? n : end + close.length;
        blank(masked, i, stop);
        i = stop;
        continue;
      }
    }
    if (c === '"' || c === "'") {
      const quote = c;
      let k = i + 1;
      while (k < n) {
        const ch = src[k] as string;
        if (ch === "\\") { k += 2; continue; }
        if (ch === quote) { k++; break; }
        if (ch === "\n") break;
        k++;
      }
      blank(masked, i, Math.min(k, n));
      i = k;
      continue;
    }
    i++;
  }
  return { masked: masked.join(""), commentMasked: commentMasked.join("") };
}

function lineStartsOf(src: string): number[] {
  const starts = [0];
  for (let i = 0; i < src.length; i++) {
    if (src[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

function lineAt(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if ((starts[mid] as number) <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

/** Declared local / parameter names in the (masked) code. */
function collectLocalNames(masked: string): Set<string> {
  const names = new Set<string>();
  const addIdent = (s: string): void => {
    const t = s.trim();
    if (/^[A-Za-z_]\w*$/.test(t)) names.add(t);
  };
  let m: RegExpExecArray | null;
  const localDecl = /\blocal\s+([A-Za-z_][\w]*(?:\s*,\s*[A-Za-z_]\w*)*)\s*(?::[^=\n]*)?(?==|[\n;]|$)/g;
  while ((m = localDecl.exec(masked)) !== null) {
    for (const part of (m[1] as string).split(",")) addIdent(part);
  }
  const localFn = /\blocal\s+function\s+([A-Za-z_]\w*)/g;
  while ((m = localFn.exec(masked)) !== null) names.add(m[1] as string);
  const fnParams = /\bfunction\b[^\n(]*\(([^)]*)\)/g;
  while ((m = fnParams.exec(masked)) !== null) {
    for (const part of (m[1] as string).split(",")) {
      const head = part.trim().split(/[\s:=]/)[0] ?? "";
      addIdent(head);
    }
  }
  const forLoop = /\bfor\s+([A-Za-z_][\w]*(?:\s*,\s*[A-Za-z_]\w*)*)\s*(?:\bin\b|=)/g;
  while ((m = forLoop.exec(masked)) !== null) {
    for (const part of (m[1] as string).split(",")) addIdent(part);
  }
  return names;
}

/** Offsets of `(` belonging to function definitions (not call sites). */
function defParenOffsets(masked: string): Set<number> {
  const out = new Set<number>();
  const re = /\bfunction\s*(?:[A-Za-z_][\w.:]*\s*)?\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked)) !== null) out.add(m.index + m[0].length - 1);
  return out;
}

/**
 * Start offset of the operand ending just before `end` (exclusive):
 * an identifier, or `ident(...)` / `(...)` for a call/paren result.
 */
function operandStart(masked: string, end: number): number {
  let p = end - 1;
  while (p >= 0 && (masked[p] === " " || masked[p] === "\t")) p--;
  if (p < 0) return end;
  if (masked[p] === ")") {
    let depth = 0;
    let q = p;
    for (; q >= 0; q--) {
      const ch = masked[q] as string;
      if (ch === ")") depth++;
      else if (ch === "(") {
        depth--;
        if (depth === 0) break;
      }
    }
    if (q < 0) return p + 1;
    let r = q - 1;
    while (r >= 0 && (masked[r] === " " || masked[r] === "\t")) r--;
    if (r >= 0 && /[\w]/.test(masked[r] as string)) {
      let s = r;
      while (s >= 0 && /[\w]/.test(masked[s] as string)) s--;
      return s + 1;
    }
    return q + 1;
  }
  if (/[\w]/.test(masked[p] as string)) {
    let s = p;
    while (s >= 0 && /[\w]/.test(masked[s] as string)) s--;
    return s + 1;
  }
  return p + 1;
}

/** Start offset of the full receiver chain ending at the separator. */
function receiverStart(masked: string, sepIdx: number): number {
  let start = operandStart(masked, sepIdx);
  for (;;) {
    let p = start - 1;
    while (p >= 0 && (masked[p] === " " || masked[p] === "\t" || masked[p] === "\n" || masked[p] === "\r")) p--;
    const ch = masked[p];
    if (ch !== "." && ch !== ":") break;
    const prev = operandStart(masked, p);
    if (prev >= start) break;
    start = prev;
  }
  return start;
}

interface AssignEvent {
  offset: number;
  name: string;
  rhsStart: number;
}

function collectAssignments(masked: string): AssignEvent[] {
  const events: AssignEvent[] = [];
  const re = /\b([A-Za-z_]\w*)\s*=(?!=)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked)) !== null) {
    const nameStart = m.index;
    let p = nameStart - 1;
    while (p >= 0 && (masked[p] === " " || masked[p] === "\t")) p--;
    if (masked[p] === "." || masked[p] === ":") continue; // member assignment
    events.push({ offset: nameStart, name: m[1] as string, rhsStart: m.index + m[0].length });
  }
  return events;
}

/** Apply one assignment to the tracked-var / shadowed-var state. */
function applyAssignment(
  ev: AssignEvent,
  commentMasked: string,
  tracked: Map<string, string>,
  shadowed: Set<string>,
): void {
  const rhs = commentMasked.slice(ev.rhsStart, ev.rhsStart + 300);
  let m: RegExpExecArray | null;
  const setClass = (cls: string | undefined): void => {
    if (cls !== undefined) {
      tracked.set(ev.name, cls);
      shadowed.delete(ev.name);
    } else {
      tracked.delete(ev.name);
      shadowed.delete(ev.name);
    }
  };
  if ((m = /^\s*[A-Za-z_][\w.]*\s*:\s*GetService\s*\(\s*(["'])([^"'\n]*)\1\s*\)/.exec(rhs)) !== null) {
    setClass(lookupClass(m[2] as string)?.className);
    return;
  }
  if ((m = /^\s*Instance\s*\.\s*new\s*\(\s*(["'])([^"'\n]*)\1\s*\)/.exec(rhs)) !== null) {
    setClass(lookupClass(m[2] as string)?.className);
    return;
  }
  if (/^\s*(?:\{|function\b)/.test(rhs)) {
    tracked.delete(ev.name);
    shadowed.add(ev.name);
    return;
  }
  if ((m = /^\s*game\s*\.\s*([A-Za-z_]\w*)\s*(?:;|\n|$)/.exec(rhs)) !== null) {
    setClass(lookupClass(m[1] as string)?.className);
    return;
  }
  if (/^\s*workspace\s*(?:;|\n|$)/.test(rhs)) {
    setClass("Workspace");
    return;
  }
  if ((m = /^\s*([A-Za-z_]\w*)\s*(?:;|\n|,|$)/.exec(rhs)) !== null) {
    const src = tracked.get(m[1] as string);
    if (src !== undefined) {
      tracked.set(ev.name, src);
      shadowed.delete(ev.name);
      return;
    }
  }
  // Unknown reassignment: any previous tracked class is stale.
  tracked.delete(ev.name);
  shadowed.delete(ev.name);
}

interface Resolved {
  cls?: string;
  shadowed: boolean;
}

function resolveReceiver(
  receiverMasked: string,
  receiverComment: string,
  tracked: Map<string, string>,
  shadowed: Set<string>,
): Resolved {
  const rawC = receiverComment.trim();
  // Inline `game:GetService("Class")` as the receiver.
  const gs = /:GetService\s*\(\s*(["'])([^"'\n]*)\1\s*\)\s*$/.exec(rawC);
  if (gs !== null && rawC.endsWith(")")) {
    const cls = lookupClass(gs[2] as string)?.className;
    return cls !== undefined ? { cls, shadowed: false } : { cls: undefined, shadowed: false };
  }
  if (rawC.endsWith(")")) return { cls: undefined, shadowed: false };

  const segments = receiverMasked
    .split(/[.:]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (segments.length === 0) return { cls: undefined, shadowed: false };

  if (segments.length === 1) {
    const seg = segments[0] as string;
    const trackedCls = tracked.get(seg);
    if (trackedCls !== undefined) return { cls: trackedCls, shadowed: false };
    if (shadowed.has(seg)) return { cls: undefined, shadowed: true };
    if (seg === "game") return { cls: undefined, shadowed: false };
    const exact = lookupClass(seg);
    if (exact !== undefined) return { cls: exact.className, shadowed: false };
    const lower = seg.toLowerCase();
    for (const className of CLASS_NAMES_BY_LENGTH) {
      if (lower.endsWith(className.toLowerCase())) {
        return { cls: className, shadowed: false };
      }
    }
    return { cls: undefined, shadowed: false };
  }

  // Literal service chain: game.Workspace, game.Players, ...
  if (segments[0] === "game") {
    const cls = lookupClass(segments[1] as string);
    if (cls !== undefined && segments.length === 2) {
      return { cls: cls.className, shadowed: false };
    }
  }
  return { cls: undefined, shadowed: false };
}

/**
 * Scan Luau source for likely API typos. Never throws; non-string or
 * empty input yields []. At most 20 warnings, deduped by (line, name).
 */
export function guardApiUsage(code: unknown): ApiWarning[] {
  try {
    if (typeof code !== "string" || code.length === 0) return [];
    const { masked, commentMasked } = maskBoth(code);
    const starts = lineStartsOf(masked);
    const locals = collectLocalNames(masked);
    const defParens = defParenOffsets(masked);
    const assignments = collectAssignments(masked);

    interface Candidate {
      offset: number;
      name: string;
      line: number;
      recStart: number;
      sepIdx: number;
    }
    const candidates: Candidate[] = [];
    const re = /([.:])\s*([A-Za-z_]\w*)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(masked)) !== null) {
      const sep = m[1] as string;
      const name = m[2] as string;
      const sepIdx = m.index + (m[0].indexOf(sep) >= 0 ? m[0].indexOf(sep) : 0);
      const nameEnd = m.index + m[0].length;
      let q = nameEnd;
      while (q < masked.length && /\s/.test(masked[q] as string)) q++;
      const follow = masked[q];
      if (sep === ":") {
        if (follow !== "(" || defParens.has(q)) continue;
      } else {
        if (follow === "(") {
          if (defParens.has(q)) continue;
        } else if (follow === "=") {
          if (masked[q + 1] === "=") continue; // comparison, not assignment
        } else {
          continue;
        }
      }
      candidates.push({
        offset: m.index + m[0].lastIndexOf(name),
        name,
        line: lineAt(starts, m.index),
        recStart: receiverStart(masked, sepIdx),
        sepIdx,
      });
    }
    candidates.sort((a, b) => a.offset - b.offset);

    const tracked = new Map<string, string>();
    const shadowed = new Set<string>();
    let assignIdx = 0;
    const warnings: ApiWarning[] = [];
    const seen = new Set<string>();

    const push = (w: ApiWarning): void => {
      const key = `${w.line}:${w.name}`;
      if (seen.has(key)) return;
      seen.add(key);
      warnings.push(w);
      if (warnings.length >= MAX_WARNINGS) {
        // Stop scanning further once capped; caller checks length.
      }
    };

    for (const cand of candidates) {
      if (warnings.length >= MAX_WARNINGS) break;
      while (assignIdx < assignments.length && (assignments[assignIdx] as AssignEvent).offset < cand.offset) {
        applyAssignment(assignments[assignIdx] as AssignEvent, commentMasked, tracked, shadowed);
        assignIdx++;
      }
      const member = cand.name;
      const memberLower = member.toLowerCase();
      if (memberLower === "new" || memberLower === "getservice") continue;

      const recMasked = masked.slice(cand.recStart, cand.sepIdx);
      const recComment = commentMasked.slice(cand.recStart, cand.sepIdx);
      const resolved = resolveReceiver(recMasked, recComment, tracked, shadowed);

      // MB-42: Luau stdlib receivers (`os.exit`, `os.date`, `string.*`, ...)
      // are not Roblox API surface and never warn.
      if (resolved.cls === undefined) {
        const recSegs = recMasked.trim().split(/[.:\s]+/).filter((s) => s.length > 0);
        if (recSegs.length > 0 && LUAU_STD_LIBS.has(recSegs[recSegs.length - 1] as string)) continue;
      }

      if (resolved.cls === undefined) {
        if (resolved.shadowed) continue;
        // Unknown receiver: only a distance-1 near-miss of a known member,
        // and never a declared local/parameter or builtin name.
        if (locals.has(member) || BUILTIN_NAMES.has(memberLower)) continue;
        if (MEMBER_HOME.has(memberLower)) continue;
        if (member.length < 3) continue;
        let best: { className: string; member: string } | undefined;
        for (const cand2 of ALL_MEMBERS) {
          if (lev(member, cand2.member, 1) === 1) {
            best = cand2;
            break;
          }
        }
        if (best !== undefined) {
          push({
            line: cand.line,
            name: member,
            suggestion: best.member,
            message: `Unknown receiver: '${member}' looks like '${best.member}' (a member of ${best.className}).`,
          });
        }
        continue;
      }

      const cls = resolved.cls;
      if (lookupMember(cls, member) !== undefined) continue;
      if (!DATATYPE_CLASSES.has(cls) && INSTANCE_MEMBER_LOWER.has(memberLower)) continue;

      const home = MEMBER_HOME.get(memberLower);
      if (home !== undefined && home.className !== cls) {
        push({
          line: cand.line,
          name: member,
          receiverClass: cls,
          suggestion: `${home.member} (exists on ${home.className})`,
          message: `'${member}' is not a member of ${cls}; it exists on ${home.className}.`,
        });
        continue;
      }

      const entry = lookupClass(cls);
      let bestMember: string | undefined;
      let bestDist = 3;
      if (entry !== undefined) {
        for (const mem of entry.members) {
          const d = lev(member, mem.member, 2);
          if (d < bestDist) {
            bestDist = d;
            bestMember = mem.member;
            if (d === 1) break;
          }
        }
      }
      if (bestMember !== undefined && bestDist <= 2) {
        push({
          line: cand.line,
          name: member,
          receiverClass: cls,
          suggestion: bestMember,
          message: `'${member}' is not a member of ${cls}; did you mean '${bestMember}'?`,
        });
      }
    }
    return warnings.slice(0, MAX_WARNINGS);
  } catch {
    return [];
  }
}
