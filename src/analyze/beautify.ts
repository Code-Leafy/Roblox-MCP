// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Luau beautifier wrapper. By default: pure layout only — never renames,
// reorders, deletes or rewrites tokens; strings and comments are byte-preserved.
// StyLua (MPL-2.0, invoke-only subprocess) is used ONLY when allowed AND the
// binary resolves; otherwise the clean-room TypeScript indent beautifier runs.
// Any StyLua failure falls back to clean-room. Never throws.
//
// Opt-in post-passes (both default OFF, default output byte-identical):
// - cleanup: deterministic removal of sourced decompiler artifacts only
//   (see cleanupDecompiled). Applied after layout.
// - rename: apply outlineLuau heuristic suggestions to single-binding locals
//   only, token-level, with collision/safety skips (see applyHeuristicRenames).
import { spawn, spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { outlineLuau } from "./outline.js";

export type BeautifyMode = "stylua" | "cleanroom";

export interface BeautifyOptions {
  styluaPath?: string;
  allowStylua?: boolean;
  indent?: number;
  configPath?: string;
  /** Opt-in decompiler-artifact cleanup after layout. Default false. */
  cleanup?: boolean;
  /** Opt-in application of outlineLuau heuristic renames. Default false. */
  rename?: boolean;
}

export interface AppliedRename {
  from: string;
  to: string;
  line: number;
}

export interface BeautifyResult {
  output: string;
  mode: BeautifyMode;
  changed: boolean;
  ok: boolean;
  errors: string[];
  warnings: string[];
  version?: string;
  fallbackReason?: "binary-absent" | "nonzero" | "timeout" | "output-guard" | "spawn-error" | null;
  /** Present only when opts.cleanup === true. Rule ids actually applied. */
  cleanupApplied?: string[];
  /** Present only when opts.rename === true. Renames actually applied. */
  renamesApplied?: AppliedRename[];
}

export interface CleanupResult {
  output: string;
  applied: string[];
  ok: boolean;
  errors: string[];
}

const MAX_CHARS = 2_000_000;
const STYLUA_TIMEOUT_MS = 10_000;
const KEYWORDS = new Set([
  "and", "break", "continue", "do", "else", "elseif", "end", "export", "false",
  "for", "function", "goto", "if", "in", "local", "nil", "not", "or", "repeat",
  "return", "then", "true", "type", "until", "while",
]);

type TokKind = "ident" | "string" | "comment" | "number" | "punct";

interface Tok {
  kind: TokKind;
  value: string; // raw text for everything except strings (decoded for strings)
  raw: string;
  line: number; // 1-based start line
  endLine: number;
  start: number;
  end: number;
}

function isDigit(c: string | undefined): boolean { return !!c && c >= "0" && c <= "9"; }
function isHexDigit(c: string | undefined): boolean {
  return !!c && (isDigit(c) || (c >= "a" && c <= "f") || (c >= "A" && c <= "F"));
}
function isIdentStart(c: string | undefined): boolean {
  return !!c && ((c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_");
}
function isIdentPart(c: string | undefined): boolean { return isIdentStart(c) || isDigit(c); }

// Lexer aware of quoted strings, long brackets [=[...]=] (strings and --[=[ comments).
// Errors mark malformed input (unterminated string/comment) so caller can pass through.
function tokenize(text: string): { tokens: Tok[]; errors: string[] } {
  const tokens: Tok[] = [];
  const errors: string[] = [];
  const n = text.length;
  let i = 0;
  let line = 1;
  const advanceNewlines = (from: number, to: number): void => {
    for (let k = from; k < to && k < n; k++) if (text[k] === "\n") line++;
  };
  while (i < n) {
    const ch = text[i] as string;
    if (ch === "\n") { line++; i++; continue; }
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\f" || ch === "\v") { i++; continue; }

    // Comments: -- line or --[==[ block ]==]
    if (ch === "-" && text[i + 1] === "-") {
      const start = i, startLine = line;
      let bodyStart = i + 2;
      let level = -1;
      if (text[bodyStart] === "[") {
        let j = bodyStart + 1, eq = 0;
        while (text[j] === "=") { eq++; j++; }
        if (text[j] === "[") level = eq;
      }
      if (level >= 0) {
        const close = "]" + "=".repeat(level) + "]";
        const openEnd = bodyStart + level + 2;
        const closeIdx = text.indexOf(close, openEnd);
        if (closeIdx === -1) {
          errors.push(`unterminated long comment at line ${startLine}`);
          i = n;
          advanceNewlines(start, n);
          tokens.push({ kind: "comment", value: text.slice(start, n), raw: text.slice(start, n), line: startLine, endLine: line, start, end: n });
          break;
        }
        const end = closeIdx + close.length;
        advanceNewlines(start, end);
        tokens.push({ kind: "comment", value: text.slice(start, end), raw: text.slice(start, end), line: startLine, endLine: line, start, end });
        i = end;
        continue;
      }
      let j = i + 2;
      while (j < n && text[j] !== "\n") j++;
      tokens.push({ kind: "comment", value: text.slice(start, j), raw: text.slice(start, j), line: startLine, endLine: startLine, start, end: j });
      i = j;
      continue;
    }

    // Long-bracket strings [[...]] / [==[...]==]
    if (ch === "[") {
      let j = i + 1, eq = 0;
      while (text[j] === "=") { eq++; j++; }
      if (text[j] === "[") {
        const start = i, startLine = line;
        const close = "]" + "=".repeat(eq) + "]";
        const contentStart = j + 1;
        const closeIdx = text.indexOf(close, contentStart);
        if (closeIdx === -1) {
          errors.push(`unterminated long string at line ${startLine}`);
          advanceNewlines(start, n);
          tokens.push({ kind: "string", value: text.slice(contentStart, n), raw: text.slice(start, n), line: startLine, endLine: line, start, end: n });
          i = n;
          break;
        }
        const end = closeIdx + close.length;
        advanceNewlines(start, end);
        tokens.push({ kind: "string", value: text.slice(contentStart, closeIdx), raw: text.slice(start, end), line: startLine, endLine: line, start, end });
        i = end;
        continue;
      }
    }

    // Quoted strings
    if (ch === '"' || ch === "'") {
      const quote = ch, start = i, startLine = line;
      i++;
      let value = "";
      let closed = false;
      while (i < n) {
        const c = text[i] as string;
        if (c === quote) { i++; closed = true; break; }
        if (c === "\n") break; // Lua quoted strings cannot span raw newlines
        if (c === "\\") {
          const e = text[i + 1];
          if (e === undefined) { i++; break; }
          if (e === "\n") { value += "\n"; line++; i += 2; continue; }
          if (e === "\r" && text[i + 2] === "\n") { value += "\n"; line++; i += 3; continue; }
          if (e === "n") { value += "\n"; i += 2; continue; }
          if (e === "t") { value += "\t"; i += 2; continue; }
          if (e === "r") { value += "\r"; i += 2; continue; }
          if (e === "z") {
            i += 2;
            while (i < n && /\s/.test(text[i] as string)) { if (text[i] === "\n") line++; i++; }
            continue;
          }
          if (isDigit(e)) {
            let digits = "", k = i + 1;
            while (k < n && digits.length < 3 && isDigit(text[k])) { digits += text[k]; k++; }
            value += String.fromCharCode(parseInt(digits, 10) & 0xff);
            i = k;
            continue;
          }
          value += e; i += 2; continue;
        }
        value += c; i++;
      }
      if (!closed) {
        errors.push(`unterminated string at line ${startLine}`);
        // consume to end of line so subsequent lines are not cascaded as errors
        const end = i;
        tokens.push({ kind: "string", value, raw: text.slice(start, end), line: startLine, endLine: startLine, start, end });
        continue;
      }
      tokens.push({ kind: "string", value, raw: text.slice(start, i), line: startLine, endLine: startLine, start, end: i });
      continue;
    }

    // Identifiers / keywords
    if (isIdentStart(ch)) {
      const start = i;
      while (i < n && isIdentPart(text[i])) i++;
      const raw = text.slice(start, i);
      tokens.push({ kind: "ident", value: raw, raw, line, endLine: line, start, end: i });
      continue;
    }

    // Numbers
    if (isDigit(ch) || (ch === "." && isDigit(text[i + 1]))) {
      const start = i;
      if (ch === "0" && (text[i + 1] === "x" || text[i + 1] === "X")) {
        i += 2;
        while (i < n && isHexDigit(text[i])) i++;
      } else if (ch === "0" && (text[i + 1] === "b" || text[i + 1] === "B")) {
        i += 2;
        while (i < n && (text[i] === "0" || text[i] === "1")) i++;
      } else {
        while (i < n && isDigit(text[i])) i++;
        if (text[i] === "." && isDigit(text[i + 1])) { i++; while (i < n && isDigit(text[i])) i++; }
        if (text[i] === "e" || text[i] === "E") {
          let k = i + 1;
          if (text[k] === "+" || text[k] === "-") k++;
          if (isDigit(text[k])) { i = k; while (i < n && isDigit(text[i])) i++; }
        }
      }
      const raw = text.slice(start, i);
      tokens.push({ kind: "number", value: raw, raw, line, endLine: line, start, end: i });
      continue;
    }

    // Punctuation / operators
    if (ch === "." && text[i + 1] === "." && text[i + 2] === ".") {
      tokens.push({ kind: "punct", value: "...", raw: "...", line, endLine: line, start: i, end: i + 3 }); i += 3; continue;
    }
    if (ch === "." && text[i + 1] === ".") {
      tokens.push({ kind: "punct", value: "..", raw: "..", line, endLine: line, start: i, end: i + 2 }); i += 2; continue;
    }
    if (ch === "=" && text[i + 1] === "=") {
      tokens.push({ kind: "punct", value: "==", raw: "==", line, endLine: line, start: i, end: i + 2 }); i += 2; continue;
    }
    if (ch === "~" && text[i + 1] === "=") {
      tokens.push({ kind: "punct", value: "~=", raw: "~=", line, endLine: line, start: i, end: i + 2 }); i += 2; continue;
    }
    if (ch === "<" && text[i + 1] === "=") {
      tokens.push({ kind: "punct", value: "<=", raw: "<=", line, endLine: line, start: i, end: i + 2 }); i += 2; continue;
    }
    if (ch === ">" && text[i + 1] === "=") {
      tokens.push({ kind: "punct", value: ">=", raw: ">=", line, endLine: line, start: i, end: i + 2 }); i += 2; continue;
    }
    if (ch === ":" && text[i + 1] === ":") {
      tokens.push({ kind: "punct", value: "::", raw: "::", line, endLine: line, start: i, end: i + 2 }); i += 2; continue;
    }
    if (ch === "+" && text[i + 1] === "=" || ch === "-" && text[i + 1] === "=" || ch === "*" && text[i + 1] === "=" || ch === "/" && text[i + 1] === "=" || ch === "%" && text[i + 1] === "=" || ch === "^" && text[i + 1] === "=" || ch === "." && text[i + 1] === "=") {
      const raw = text.slice(i, i + 2);
      tokens.push({ kind: "punct", value: raw, raw, line, endLine: line, start: i, end: i + 2 }); i += 2; continue;
    }
    tokens.push({ kind: "punct", value: ch, raw: ch, line, endLine: line, start: i, end: i + 1 });
    i++;
  }
  return { tokens, errors };
}

function detectEol(source: string): "\r\n" | "\n" {
  let crlf = 0, lf = 0;
  for (let i = 0; i < source.length; i++) {
    if (source[i] === "\n") { if (i > 0 && source[i - 1] === "\r") crlf++; else lf++; }
  }
  return crlf > lf ? "\r\n" : "\n";
}

function restoreEol(text: string, eol: "\r\n" | "\n"): string {
  if (eol === "\n") return text;
  return text.replace(/\r?\n/g, "\r\n");
}

const LEADING_CLOSERS = new Set(["end", "until", "else", "elseif"]);
const OPENERS = new Set(["function", "then", "do", "repeat"]);

function cleanRoom(source: string, opts?: BeautifyOptions): BeautifyResult {
  const warnings: string[] = [];
  const unchanged = (errs: string[], warns: string[]): BeautifyResult => ({
    output: source, mode: "cleanroom", changed: false, ok: errs.length === 0, errors: errs, warnings: warns,
  });
  try {
    if (typeof source !== "string") {
      return { output: "", mode: "cleanroom", changed: false, ok: false, errors: ["input is not a string"], warnings };
    }
    if (source.length === 0) return { output: source, mode: "cleanroom", changed: false, ok: true, errors: [], warnings };
    if (source.length > MAX_CHARS) {
      warnings.push("too-large");
      return { output: source, mode: "cleanroom", changed: false, ok: true, errors: [], warnings };
    }
    const indentUnit = (typeof opts?.indent === "number" && Number.isFinite(opts.indent) && opts.indent >= 0)
      ? Math.floor(opts.indent) : 2;
    const eol = detectEol(source);
    const text = source.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

    const { tokens, errors: lexErrors } = tokenize(text);
    if (lexErrors.length > 0) {
      // Malformed input: pass through unchanged, never guess.
      return { output: source, mode: "cleanroom", changed: false, ok: false, errors: lexErrors, warnings };
    }

    // Split into lines, retaining a trailing empty line when text ends with \n.
    const lines = text.split("\n");
    const lineStarts: number[] = new Array(lines.length);
    {
      let off = 0;
      for (let li = 0; li < lines.length; li++) {
        lineStarts[li] = off;
        off += (lines[li] as string).length + 1;
      }
    }
    const toksOnLine: Tok[][] = lines.map(() => []);
    const verbatimLines = new Set<number>();
    for (const t of tokens) {
      const idx = t.line - 1;
      if (idx >= 0 && idx < toksOnLine.length) (toksOnLine[idx] as Tok[]).push(t);
      for (let l = t.line + 1; l <= t.endLine; l++) verbatimLines.add(l);
    }

    const out: string[] = [];
    let depth = 0;
    let blankRun = 0;
    let warnedContinuation = false;
    for (let li = 0; li < lines.length; li++) {
      const lineNo = li + 1;
      const origLine = lines[li] as string;
      if (verbatimLines.has(lineNo)) {
        // Interior line of a multi-line string/comment: byte-preserved.
        out.push(origLine);
        blankRun = 0;
        continue;
      }
      const toks = toksOnLine[li] as Tok[];
      if (toks.length === 0) {
        if (origLine.trim().length === 0) {
          blankRun++;
          if (blankRun <= 2) out.push("");
        } else {
          // Leading whitespace with no tokens on this line (e.g. between multiline pieces).
          out.push(origLine);
          blankRun = 0;
        }
        continue;
      }
      blankRun = 0;

      // Compute leading closers (dedent before printing).
      let leadingClosers = 0;
      for (const t of toks) {
        if (t.kind === "ident" && LEADING_CLOSERS.has(t.value)) { leadingClosers++; continue; }
        if (t.kind === "punct" && t.value === "}") { leadingClosers++; continue; }
        break;
      }
      // Continuation heuristics.
      const first = toks[0] as Tok;
      let continuation = 0;
      let useOriginalIndent = false;
      if (first.kind === "ident" && (first.value === "and" || first.value === "or")) continuation = 1;
      else if (first.kind === "punct" && first.value === "..") continuation = 1;
      else if (first.kind === "punct" && first.value === ")") {
        useOriginalIndent = true;
        if (!warnedContinuation) { warnedContinuation = true; warnings.push("clean-room: continuation line kept original indentation"); }
      }

      const printDepth = Math.max(0, depth - leadingClosers) + continuation;
      const base = lineStarts[li] as number;
      const contentStart = first.start;
      let maxEnd = first.end;
      for (const t of toks) if (t.end > maxEnd) maxEnd = t.end;
      const lineEndAbs = base + origLine.length;
      const contentEnd = Math.min(maxEnd, lineEndAbs);
      const content = text.slice(contentStart, contentEnd);
      if (useOriginalIndent) {
        const leadLen = contentStart - base;
        out.push(origLine.slice(0, leadLen) + content);
      } else {
        out.push(" ".repeat(printDepth * indentUnit) + content);
      }

      // Update depth from tokens on this line (inline open/close cancel naturally).
      for (const t of toks) {
        if (t.kind === "ident") {
          if (OPENERS.has(t.value)) depth++;
          else if (t.value === "end" || t.value === "until" || t.value === "elseif") {
            if (depth > 0) depth--; else depth = 0;
          }
        } else if (t.kind === "punct") {
          if (t.value === "{") depth++;
          else if (t.value === "}") { if (depth > 0) depth--; else depth = 0; }
        }
      }
    }

    const resultText = out.join("\n");
    const restored = restoreEol(resultText, eol);
    return {
      output: restored,
      mode: "cleanroom",
      changed: restored !== source,
      ok: true,
      errors: [],
      warnings,
    };
  } catch (err) {
    return unchanged([`clean-room error: ${err instanceof Error ? err.message : String(err)}`], warnings);
  }
}

// ---- opt-in decompiler-artifact cleanup (sourced rules only) ----
//
// Sourced from (artifactPatterns, executorDecompile
// cleanupRules, recommendations.cleanupRules) and
// - "Strip known sentinel strings ('[Source Not Accessible]', '[bytecode]',
//   '-- decompiled by ...' headers) before any further text processing"
//   (Community wrapper pipelines / BetterDecompiler entry).
// - "Strip leading provenance comment blocks before line-based analysis"
//   and evidence headers are "metadata, not code" (PumbaaDev/jte entries).
//
// Deliberately NOT implemented (research gates them on non-textual info, so a
// deterministic text pass cannot prove them safe/unambiguous):
// - `__pc` state-machine recovery: "never regex-patch individual state
//   transitions" — needs CFG/relooper over bytecode rows.
// - `_ENV`/`getfenv` collapse: only "when _ENV is never reassigned and never
//   captured" — capture/reassignment across closures is not provable from text.
// - Vararg tightening: only when proto isvararg==0 — not present in source text.
// - Tailcall CALL+RETURN fusion: needs open-result (B=0) bytecode arity; the
//   text form `local t = f(); return t` truncates multret differently.
// - Constant-folding residue / number reformatting: "never re-fold" arithmetic.
// - Placeholder-local renaming (l_0/v0/...): handled only by the separate
//   opt-in rename pass below, never by cleanup.
// Ordinary strings and comments are never altered: sentinel lines inside any
// string/comment token span are protected, and only leading sourced header
// comment lines are removed. Malformed input passes through unchanged.
export function cleanupDecompiled(source: string): CleanupResult {
  try {
    if (typeof source !== "string") {
      return { output: "", applied: [], ok: false, errors: ["input is not a string"] };
    }
    if (source.length === 0) return { output: source, applied: [], ok: true, errors: [] };
    if (source.length > MAX_CHARS) return { output: source, applied: [], ok: true, errors: [] };
    const eol = detectEol(source);
    let cur = source.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    {
      const { errors } = tokenize(cur);
      if (errors.length > 0) return { output: source, applied: [], ok: false, errors };
    }
    const applied: string[] = [];

    // Rule 1: strip-sentinel-lines — whole lines that are exactly a sourced
    // dumper sentinel, outside every string/comment token span.
    {
      const { tokens } = tokenize(cur);
      const protectedLines = new Set<number>();
      for (const t of tokens) {
        if (t.kind === "string" || t.kind === "comment") {
          for (let l = t.line; l <= t.endLine; l++) protectedLines.add(l);
        }
      }
      const lines = cur.split("\n");
      let removed = false;
      const kept = lines.filter((line, idx) => {
        if (protectedLines.has(idx + 1)) return true;
        const trimmed = line.trim();
        if (trimmed === "[Source Not Accessible]" || trimmed === "[bytecode]") {
          removed = true;
          return false;
        }
        return true;
      });
      if (removed) {
        cur = kept.join("\n");
        applied.push("strip-sentinel-lines");
      }
    }

    // Rule 2: strip-provenance-header — leading comment-only region (before the
    // first code token) lines matching `-- decompiled by ...` or an
    // evidence/provenance header marker. Other leading comments are kept.
    {
      const { tokens } = tokenize(cur);
      const firstCode = tokens.find((t) => t.kind !== "comment");
      const headerEndLine = firstCode ? firstCode.line - 1 : Number.MAX_SAFE_INTEGER;
      const lines = cur.split("\n");
      // Our own saveinstance capture attribution is never stripped: the
      // loader prepends "-- Decompiled by Roblox-MCP ..." (loader.lua
      // siSwapDecompilerHeader); provenance headers we planted must
      // survive cleanup by design.
      const isSiHeader = (raw: string): boolean =>
        /^\s*--\s*Decompiled by Roblox-MCP\b/.test(raw);
      const isHeaderComment = (raw: string): boolean =>
        !isSiHeader(raw) &&
        (/decompiled\s+by\b/i.test(raw) || /^\s*--[=[]*\s*(evidence|provenance)\b/i.test(raw));
      // Map line -> comment tokens wholly starting on that line in the header.
      const removeLines = new Set<number>();
      for (const t of tokens) {
        if (t.kind !== "comment" || t.line > headerEndLine) continue;
        if (!isHeaderComment(t.value)) continue;
        // Only remove when the token's spanned lines carry no code tokens.
        const spannedHasCode = tokens.some(
          (o) => o.kind !== "comment" && o.line >= t.line && o.line <= t.endLine,
        );
        if (spannedHasCode) continue;
        // Only remove a line-comment token when it is the line's sole content
        // (modulo whitespace); multi-line block headers remove all their lines.
        for (let l = t.line; l <= t.endLine; l++) removeLines.add(l);
      }
      // Line comments sharing a line with code never qualify above (their line
      // has a code token, or is past headerEndLine); verify sole-content for
      // single-line removals whose line also holds another comment token.
      if (removeLines.size > 0) {
        const kept = lines.filter((_, idx) => !removeLines.has(idx + 1));
        // Drop leading blank lines left behind by a stripped header.
        while (kept.length > 0 && (kept[0] as string).trim() === "") kept.shift();
        cur = kept.join("\n");
        applied.push("strip-provenance-header");
      }
    }

    return { output: restoreEol(cur, eol), applied, ok: true, errors: [] };
  } catch (err) {
    return {
      output: typeof source === "string" ? source : "",
      applied: [],
      ok: false,
      errors: [`cleanup error: ${err instanceof Error ? err.message : String(err)}`],
    };
  }
}

// ---- opt-in heuristic rename application ----
//
// Applies outlineLuau(source).renames (heuristic:true suggestions) token-level,
// ONLY when the name has exactly one binding site that is a local declaration
// (local var / local function / parameter / for variable). Any ambiguity skips
// the whole rename: multiple binding sites (shadowing/redeclaration), a global
// function binding, references before the binding, field-access (`a.b`, `a:b`),
// method/type (`:`-prefixed), label (`::x`), or table-constructor key positions
// (outline's own safety skips, re-checked here), >20 occurrences, or a target
// name already present as any identifier token in the text (collision).
// outlineLuau already uniquifies suggestions against all identifiers; the
// target-collision check is repeated on the final text regardless.
// No comments are injected: the mapping is returned only, source stays clean.
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function collectBindingSites(tokens: Tok[]): Map<string, { idx: number; kind: string }[]> {
  const sites = new Map<string, { idx: number; kind: string }[]>();
  const add = (name: string, idx: number, kind: string): void => {
    const arr = sites.get(name) ?? [];
    arr.push({ idx, kind });
    sites.set(name, arr);
  };
  const isId = (t: Tok | undefined, v?: string): boolean =>
    !!t && t.kind === "ident" && (v === undefined || t.value === v);
  const isP = (t: Tok | undefined, v: string): boolean =>
    !!t && t.kind === "punct" && t.value === v;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as Tok;
    if (t.kind !== "ident") continue;

    if (t.value === "local") {
      if (isId(tokens[i + 1], "function") && isId(tokens[i + 2]) && !KEYWORDS.has((tokens[i + 2] as Tok).value)) {
        add((tokens[i + 2] as Tok).value, i + 2, "local-function");
        continue;
      }
      // Local name list, mirroring outline's parseLocalNames (optional
      // `: Type` annotations skipped to "," or "=" at bracket depth 0).
      let k = i + 1;
      while (k < tokens.length) {
        const tk = tokens[k] as Tok;
        if (tk.kind !== "ident" || KEYWORDS.has(tk.value)) break;
        add(tk.value, k, "local");
        k++;
        if (isP(tokens[k], ":")) {
          k++;
          let bal = 0;
          while (k < tokens.length) {
            const tt = tokens[k] as Tok;
            if (tt.kind === "punct" && (tt.value === "(" || tt.value === "{" || tt.value === "[" || tt.value === "<")) bal++;
            if (tt.kind === "punct" && (tt.value === ")" || tt.value === "}" || tt.value === "]" || tt.value === ">")) bal--;
            if (tt.kind === "punct" && tt.value === "," && bal <= 0) break;
            if (tt.kind === "punct" && tt.value === "=" && bal <= 0) break;
            k++;
          }
        }
        if (isP(tokens[k], ",")) { k++; continue; }
        break;
      }
      continue;
    }

    if (t.value === "function") {
      const prev = i > 0 ? tokens[i - 1] : undefined;
      const afterLocal = isId(prev, "local");
      // Global function name chain `function a.b.c(` — a non-local binding
      // (skipped for `local function`, whose binding was added above; its
      // parameters are still collected by the block below).
      if (!afterLocal && isId(tokens[i + 1]) && !isP(tokens[i + 1], "(")) {
        let j = i + 1;
        let lastNameIdx = -1;
        while (isId(tokens[j])) {
          lastNameIdx = j;
          j++;
          if ((isP(tokens[j], ".") || isP(tokens[j], ":")) && isId(tokens[j + 1])) { j++; continue; }
          break;
        }
        if (lastNameIdx >= 0 && isP(tokens[j], "(") && !KEYWORDS.has((tokens[lastNameIdx] as Tok).value)) {
          add((tokens[lastNameIdx] as Tok).value, lastNameIdx, "global-function");
        }
      }
      // Fall through to parameter collection.
    }

    if (t.value === "function") {
      // Parameters: first ident of each top-level comma segment in `(...)`.
      let open = -1;
      for (let j = i + 1; j < tokens.length && j <= i + 64; j++) {
        const tj = tokens[j] as Tok;
        if (isP(tj, "(")) { open = j; break; }
        if (!(tj.kind === "ident" || isP(tj, ".") || isP(tj, ":") || isP(tj, "<") || isP(tj, ">"))) break;
      }
      if (open < 0) continue;
      let bal = 0;
      let segFirst = true;
      for (let j = open + 1; j < tokens.length; j++) {
        const tj = tokens[j] as Tok;
        if (tj.kind === "punct" && (tj.value === "(" || tj.value === "{" || tj.value === "[" || tj.value === "<")) { bal++; segFirst = false; continue; }
        if (tj.kind === "punct" && (tj.value === ")" || tj.value === "}" || tj.value === "]" || tj.value === ">")) {
          if (tj.value === ")" && bal === 0) break;
          bal--; continue;
        }
        if (tj.kind === "punct" && tj.value === "," && bal === 0) { segFirst = true; continue; }
        if (segFirst && bal === 0 && tj.kind === "ident" && !KEYWORDS.has(tj.value)) {
          const nx = tokens[j + 1];
          if (isP(nx, ",") || isP(nx, ")") || isP(nx, ":") || isP(nx, "=")) add(tj.value, j, "param");
        }
        segFirst = false;
      }
      continue;
    }

    if (t.value === "for") {
      let j = i + 1;
      while (isId(tokens[j]) && !KEYWORDS.has((tokens[j] as Tok).value)) {
        add((tokens[j] as Tok).value, j, "for");
        j++;
        if (isP(tokens[j], ",")) { j++; continue; }
        break;
      }
    }
  }
  return sites;
}

function applyHeuristicRenames(text: string): { output: string; applied: AppliedRename[] } {
  const { tokens, errors } = tokenize(text);
  if (errors.length > 0) return { output: text, applied: [] };
  let outline: ReturnType<typeof outlineLuau>;
  try {
    outline = outlineLuau(text);
  } catch {
    return { output: text, applied: [] };
  }
  if (outline.renames.length === 0) return { output: text, applied: [] };

  const allIdents = new Set<string>();
  for (const t of tokens) if (t.kind === "ident") allIdents.add(t.value);
  const sites = collectBindingSites(tokens);
  const isP = (t: Tok | undefined, v: string): boolean => !!t && t.kind === "punct" && t.value === v;

  interface Edit { start: number; end: number; text: string }
  const edits: Edit[] = [];
  const applied: AppliedRename[] = [];
  const claimedTargets = new Set<string>();

  for (const r of outline.renames) {
    if (r.heuristic !== true || !r.to || r.to !== r.suggested) continue;
    const from = r.original;
    const to = r.to;
    if (!IDENT_RE.test(to) || KEYWORDS.has(to) || to === from) continue;
    if (allIdents.has(to) || claimedTargets.has(to)) continue; // collision in scope text
    const binding = sites.get(from);
    if (!binding || binding.length !== 1) continue; // local-only, unambiguous
    const kind = (binding[0] as { kind: string }).kind;
    if (kind !== "local" && kind !== "local-function" && kind !== "param" && kind !== "for") continue;
    const bindingIdx = (binding[0] as { idx: number }).idx;
    const bindingTok = tokens[bindingIdx] as Tok;

    const occIdx: number[] = [];
    let unsafe = false;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i] as Tok;
      if (t.kind !== "ident" || t.value !== from) continue;
      occIdx.push(i);
      if (i !== bindingIdx) {
        const prev = i > 0 ? tokens[i - 1] : undefined;
        const next = tokens[i + 1];
        if (isP(prev, ".") || isP(prev, ":") || isP(prev, "::") || isP(next, "::")) unsafe = true;
        // Table-constructor key: `name =` right after `{` or `,` (binding
        // positions such as `local a, q =` are exempted via i !== bindingIdx).
        if (isP(next, "=") && (isP(prev, "{") || isP(prev, ","))) unsafe = true;
        if (t.start < bindingTok.start) unsafe = true; // pre-declaration reference
      }
    }
    if (unsafe || occIdx.length === 0 || occIdx.length > 20) continue;

    for (const i of occIdx) {
      const t = tokens[i] as Tok;
      edits.push({ start: t.start, end: t.end, text: to });
    }
    claimedTargets.add(to);
    applied.push({ from, to, line: r.line });
  }

  if (edits.length === 0) return { output: text, applied: [] };
  edits.sort((a, b) => b.start - a.start);
  let out = text;
  for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return { output: out, applied };
}

// Post-layout opt-in passes. Called only when opts.cleanup/rename is true;
// with both off the base result is returned untouched (byte-identical).
function applyOptInPasses(base: BeautifyResult, original: string, opts?: BeautifyOptions): BeautifyResult {
  if (opts?.cleanup !== true && opts?.rename !== true) return base;
  let output = base.output;
  let cleanupApplied: string[] | undefined;
  let renamesApplied: AppliedRename[] | undefined;
  const warnings = [...base.warnings];
  const errors = [...base.errors];
  let passesOk = base.ok;

  if (opts?.cleanup === true) {
    const c = cleanupDecompiled(output);
    cleanupApplied = c.applied;
    if (c.ok) {
      output = c.output;
    } else if (base.ok) {
      // Base reported success but cleanup could not lex its output: keep the
      // base output untouched and surface the failure.
      passesOk = false;
      for (const e of c.errors) if (!errors.includes(e)) errors.push(e);
    } else {
      // Malformed passthrough: output stays byte-identical to base.
      passesOk = false;
    }
  }
  if (opts?.rename === true) {
    if (passesOk) {
      const r = applyHeuristicRenames(output);
      output = r.output;
      renamesApplied = r.applied;
    } else {
      renamesApplied = [];
    }
  }
  return {
    ...base,
    output,
    changed: output !== original,
    ok: passesOk,
    errors,
    warnings,
    ...(cleanupApplied !== undefined ? { cleanupApplied } : {}),
    ...(renamesApplied !== undefined ? { renamesApplied } : {}),
  };
}

function isExecutableFile(p: string): boolean {
  try { return existsSync(p) && statSync(p).isFile(); } catch { return false; }
}

function resolveStylua(opts?: BeautifyOptions): string | null {
  const candidates: string[] = [];
  if (opts?.styluaPath) candidates.push(opts.styluaPath);
  if (process.env.ROBLOX_MCP_STYLUA_PATH) candidates.push(process.env.ROBLOX_MCP_STYLUA_PATH);
  for (const c of candidates) if (isExecutableFile(c)) return c;
  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    const r = spawnSync(cmd, ["stylua"], { encoding: "utf8", timeout: 2000, windowsHide: true });
    if (r.status === 0 && typeof r.stdout === "string") {
      const first = r.stdout.split(/\r?\n/).map((s) => s.trim()).find((s) => s.length > 0);
      if (first && isExecutableFile(first)) return first;
    }
  } catch { /* not resolvable */ }
  return null;
}

function runStylua(bin: string, input: string, opts?: BeautifyOptions): Promise<{ ok: true; output: string } | { ok: false; reason: "nonzero" | "timeout" | "output-guard" | "spawn-error"; detail: string }> {
  return new Promise((resolve) => {
    const args = ["-", "--syntax", "luau", "--no-editorconfig"];
    if (opts?.configPath) { args.length = 0; args.push("-", "--syntax", "luau", "--config-path", opts.configPath); }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (v: { ok: true; output: string } | { ok: false; reason: "nonzero" | "timeout" | "output-guard" | "spawn-error"; detail: string }): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(v);
    };
    let child;
    try {
      child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"], shell: false, windowsHide: true });
    } catch (err) {
      resolve({ ok: false, reason: "spawn-error", detail: err instanceof Error ? err.message : String(err) });
      return;
    }
    const outChunks: string[] = [];
    const errChunks: string[] = [];
    let outBytes = 0;
    const maxOut = Math.max(2 * Buffer.byteLength(input, "utf8") + 4096, 65536);
    timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish({ ok: false, reason: "timeout", detail: "timeout" });
    }, STYLUA_TIMEOUT_MS);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      outBytes += Buffer.byteLength(chunk, "utf8");
      if (outBytes > maxOut) {
        try { child.kill(); } catch { /* ignore */ }
        finish({ ok: false, reason: "output-guard", detail: "output-guard" });
        return;
      }
      outChunks.push(chunk);
    });
    child.stderr?.on("data", (chunk: string) => { if (errChunks.join("").length < 4096) errChunks.push(chunk); });
    child.on("error", (err) => finish({ ok: false, reason: "spawn-error", detail: err.message }));
    child.on("close", (code) => {
      const stdout = outChunks.join("");
      if (code !== 0) {
        const firstErr = errChunks.join("").split(/\r?\n/).find((l) => l.trim().length > 0) ?? `exit ${code}`;
        finish({ ok: false, reason: "nonzero", detail: firstErr.trim().slice(0, 200) });
        return;
      }
      if (input.length > 0 && stdout.length === 0) {
        finish({ ok: false, reason: "nonzero", detail: "empty output" });
        return;
      }
      finish({ ok: true, output: stdout });
    });
    try {
      child.stdin?.on("error", () => { /* EPIPE handled via close/error */ });
      child.stdin?.end(input, "utf8");
    } catch {
      finish({ ok: false, reason: "spawn-error", detail: "stdin write failed" });
    }
  });
}

export async function beautifyLuau(source: string, opts?: BeautifyOptions): Promise<BeautifyResult> {
  let original: string;
  try {
    if (typeof source !== "string") {
      return { output: "", mode: "cleanroom", changed: false, ok: false, errors: ["input is not a string"], warnings: [] };
    }
    original = source;
  } catch (err) {
    return { output: "", mode: "cleanroom", changed: false, ok: false, errors: [`beautify error: ${err instanceof Error ? err.message : String(err)}`], warnings: [] };
  }

  let fallbackReason: BeautifyResult["fallbackReason"] = null;
  const warnings: string[] = [];
  if (opts?.allowStylua !== false && original.length > 0 && original.length <= MAX_CHARS) {
    let bin: string | null = null;
    try { bin = resolveStylua(opts); } catch { bin = null; }
    if (bin) {
      try {
        const eol = detectEol(original);
        const lfInput = original.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
        const res = await runStylua(bin, lfInput, opts);
        if (res.ok) {
          const restored = restoreEol(res.output.replace(/\r\n/g, "\n"), eol);
          return applyOptInPasses({
            output: restored,
            mode: "stylua",
            changed: restored !== original,
            ok: true,
            errors: [],
            warnings,
            fallbackReason: null,
          }, original, opts);
        }
        fallbackReason = res.reason;
        warnings.push(`stylua-${res.reason}: ${res.detail}`);
      } catch (err) {
        fallbackReason = "spawn-error";
        warnings.push(`stylua-spawn-error: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      fallbackReason = "binary-absent";
      warnings.push("stylua-binary-absent");
    }
  } else if (opts?.allowStylua === false) {
    warnings.push("stylua-disabled-by-option");
  }

  const cr = cleanRoom(original, opts);
  return applyOptInPasses({
    ...cr,
    warnings: [...warnings, ...cr.warnings],
    ...(fallbackReason ? { fallbackReason } : { fallbackReason: null }),
  }, original, opts);
}

export const __testing = { tokenize, cleanRoom };
