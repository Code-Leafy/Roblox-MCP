// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Static source analyzer for decompiled Luau. Pure TS, no execution:
// no eval/Function/vm, and Decode candidates are literal transforms only
// (decimal escapes, string.char byte lists, base64/hex blobs) plus a
// detect-only IronBrew XOR-template flag. Erasable TS only.
import { Buffer } from "node:buffer";

export interface AnalyzeOptions {
  maxChars?: number;
  decode?: boolean;
  maxResultsPerKind?: number;
}

export interface SourceString {
  value: string;
  line: number;
  confidence: "high" | "medium";
}
export interface Concatenation {
  line: number;
  parts: string[];
}
export interface LineValue {
  value: string;
  line: number;
}
export interface SourceNumber {
  raw: string;
  value?: number;
  line: number;
  kind: "dec" | "hex" | "sci" | "large";
}
export interface SourceIdentifier {
  name: string;
  count: number;
}
export interface RequireTarget {
  target: string | number;
  line: number;
}
export interface SourceComment {
  text: string;
  line: number;
}
export interface DecodedCandidate {
  pattern: string;
  line: number;
  decoded?: string;
  confidence: "high" | "medium" | "low";
}

export interface SourceAnalysis {
  stats: { chars: number; lines: number; truncated: boolean };
  strings: SourceString[];
  concatenations: Concatenation[];
  urls: LineValue[];
  remoteNames: LineValue[];
  numbers: SourceNumber[];
  identifiers: SourceIdentifier[];
  requires: RequireTarget[];
  comments: SourceComment[];
  decoded?: DecodedCandidate[];
  errors: string[];
}

export const DEFAULT_MAX_CHARS = 2_000_000;
export const DEFAULT_MAX_RESULTS_PER_KIND = 500;
export const IDENTIFIERS_CAP = 50;

const KEYWORDS = new Set([
  "and", "break", "continue", "do", "else", "elseif", "end", "export", "false",
  "for", "function", "goto", "if", "in", "local", "nil", "not", "or", "repeat",
  "return", "then", "true", "type", "until", "while",
]);

interface Token {
  kind: "string" | "number" | "ident" | "punct";
  value: string; // decoded string / identifier name / raw number text / punct text
  line: number;
  offset: number;
  numValue?: number;
  intValue?: number; // integer value for plain decimal integer tokens
}

// Remote-ish name heuristic. Deliberately narrow (case-sensitive class
// names / Remote-prefixed identifiers) so plain words are not flagged.
const REMOTE_RE = /(?:RemoteEvent|RemoteFunction|BindableEvent|BindableFunction)|^Remote[A-Z]|Remote$/;
const REMOTE_CALLS = new Set(["FireServer", "InvokeServer"]);

function isDigit(c: string): boolean { return c >= "0" && c <= "9"; }
function isHexDigit(c: string): boolean {
  return isDigit(c) || (c >= "a" && c <= "f") || (c >= "A" && c <= "F");
}
function isIdentStart(c: string): boolean {
  return (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_";
}
function isIdentPart(c: string): boolean { return isIdentStart(c) || isDigit(c); }
function isPrintableText(s: string): boolean {
  if (s.length === 0) return false;
  let ok = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if ((code >= 32 && code <= 126) || code === 9 || code === 10 || code === 13) ok++;
  }
  return ok / s.length >= 0.95;
}
function countLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return starts;
}
function lineAt(starts: number[], offset: number): number {
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((starts[mid] as number) <= offset) lo = mid; else hi = mid - 1;
  }
  return lo + 1;
}

export function analyzeSource(source: string, opts?: AnalyzeOptions): SourceAnalysis {
  const errors: string[] = [];
  const optMax = opts?.maxChars;
  const maxChars = (typeof optMax === "number" && Number.isFinite(optMax) && optMax >= 0)
    ? Math.floor(optMax) : DEFAULT_MAX_CHARS;
  const optCap = opts?.maxResultsPerKind;
  const cap = (typeof optCap === "number" && Number.isFinite(optCap) && optCap >= 0)
    ? Math.floor(optCap) : DEFAULT_MAX_RESULTS_PER_KIND;
  const wantDecode = opts?.decode === true;

  const empty = (): SourceAnalysis => ({
    stats: { chars: 0, lines: 0, truncated: false },
    strings: [], concatenations: [], urls: [], remoteNames: [], numbers: [],
    identifiers: [], requires: [], comments: [],
    ...(wantDecode ? { decoded: [] } : {}),
    errors: [...errors],
  });

  try {
    if (typeof source !== "string") {
      errors.push("input is not a string");
      return empty();
    }
    let truncated = false;
    let text = source;
    if (source.length > maxChars) {
      truncated = true;
      text = source.slice(0, maxChars);
      // Do not split a surrogate pair at the truncation boundary.
      if (text.length > 0) {
        const last = text.charCodeAt(text.length - 1);
        if (last >= 0xd800 && last <= 0xdbff) text = text.slice(0, -1);
      }
    }
    const lineStarts = countLineStarts(text);
    const lines = text.length === 0 ? 0 : lineStarts.length;

    // Binary-ish heuristic: many control chars => probably not Luau source.
    if (text.length > 0) {
      let ctrl = 0;
      const sample = Math.min(text.length, 8192);
      for (let i = 0; i < sample; i++) {
        const c = text.charCodeAt(i);
        if (c < 32 && c !== 9 && c !== 10 && c !== 13) ctrl++;
      }
      if (ctrl / sample > 0.05) errors.push("input appears binary/non-Luau (many control characters)");
    }

    const strings: SourceString[] = [];
    const comments: SourceComment[] = [];
    const numbers: SourceNumber[] = [];
    const tokens: Token[] = [];
    const cappedKinds = new Set<string>();
    const pushCapped = (kind: string, arr: unknown[], item: unknown): void => {
      if (arr.length < cap) arr.push(item);
      else if (!cappedKinds.has(kind)) { cappedKinds.add(kind); errors.push(`cap reached for ${kind}`); }
    };
    const decimalEscapeCounts: number[] = []; // parallel to string tokens order (for decode)
    const stringTokenRaw: string[] = [];

    let i = 0;
    const n = text.length;
    let line = 1;
    const bump = (ch: string): void => { if (ch === "\n") line++; };

    while (i < n) {
      const ch = text[i] as string;

      // Comments: -- line, --[[...]], --[==[...]==]
      if (ch === "-" && text[i + 1] === "-") {
        const start = i, startLine = line;
        let bodyStart = i + 2;
        let level = -1;
        if (text[bodyStart] === "[") {
          let j = bodyStart + 1, eq = 0;
          while (text[j] === "=") { eq++; j++; }
          if (text[j] === "[") level = eq;
        }
        let bodyEnd: number;
        if (level >= 0) {
          const openLen = level + 3; // --[==[
          let k = bodyStart + openLen;
          // Lua skips a first newline after a long-bracket opener.
          if (text[k] === "\r" && text[k + 1] === "\n") k += 2; else if (text[k] === "\n") k += 1;
          bodyStart = k;
          const close = "]" + "=".repeat(level) + "]";
          const closeIdx = text.indexOf(close, k);
          if (closeIdx === -1) {
            bodyEnd = n;
            errors.push(`unterminated long comment at line ${startLine}`);
            i = n;
          } else {
            bodyEnd = closeIdx;
            i = closeIdx + close.length;
          }
        } else {
          let j = i + 2;
          while (j < n && text[j] !== "\n") j++;
          bodyEnd = j;
          i = j;
        }
        for (let k = start; k < i && k < n; k++) bump(text[k] as string);
        const commentText = text.slice(bodyStart, bodyEnd);
        pushCapped("comments", comments, { text: commentText.trim(), line: startLine });
        tokens.push({ kind: "punct", value: " ", line: startLine, offset: start });
        continue;
      }

      // Long-bracket strings [[...]] / [==[...]==]
      if (ch === "[") {
        let j = i + 1, eq = 0;
        while (text[j] === "=") { eq++; j++; }
        if (text[j] === "[") {
          const startLine = line, startOff = i;
          let k = j + 1;
          if (text[k] === "\r" && text[k + 1] === "\n") k += 2; else if (text[k] === "\n") k += 1;
          const close = "]" + "=".repeat(eq) + "]";
          const closeIdx = text.indexOf(close, k);
          let value: string, conf: "high" | "medium" = "high";
          if (closeIdx === -1) {
            value = text.slice(k); i = n; conf = "medium";
            errors.push(`unterminated long string at line ${startLine}`);
          } else {
            value = text.slice(k, closeIdx);
            i = closeIdx + close.length;
          }
          for (let x = startOff; x < i; x++) bump(text[x] as string);
          pushCapped("strings", strings, { value, line: startLine, confidence: conf });
          tokens.push({ kind: "string", value, line: startLine, offset: startOff });
          decimalEscapeCounts.push(0);
          stringTokenRaw.push(value);
          continue;
        }
        // fall through: '[' punct
      }

      // Quoted strings
      if (ch === '"' || ch === "'") {
        const quote = ch, startLine = line, startOff = i;
        i++;
        let value = "";
        let decEscapes = 0;
        let conf: "high" | "medium" = "high";
        let closed = false;
        while (i < n) {
          const c = text[i] as string;
          if (c === quote) { i++; closed = true; break; }
          if (c === "\n") break; // unterminated at end of line
          if (c === "\\") {
            const e = text[i + 1];
            if (e === undefined) { i++; break; }
            if (e === "\n" || (e === "\r" && text[i + 2] === "\n")) {
              value += "\n"; line++;
              i += e === "\r" ? 3 : 2;
              continue;
            }
            if (e === "n") { value += "\n"; i += 2; continue; }
            if (e === "t") { value += "\t"; i += 2; continue; }
            if (e === "r") { value += "\r"; i += 2; continue; }
            if (e === "a") { value += "\x07"; i += 2; continue; }
            if (e === "b") { value += "\b"; i += 2; continue; }
            if (e === "f") { value += "\f"; i += 2; continue; }
            if (e === "v") { value += "\v"; i += 2; continue; }
            if (e === "\\" || e === '"' || e === "'") { value += e; i += 2; continue; }
            if (e === "z") {
              i += 2;
              while (i < n && /\s/.test(text[i] as string)) { bump(text[i] as string); i++; }
              continue;
            }
            if (e === "x") {
              let hex = "", k = i + 2;
              while (k < n && hex.length < 2 && isHexDigit(text[k] as string)) { hex += text[k]; k++; }
              if (hex.length > 0) { value += String.fromCharCode(parseInt(hex, 16)); i = k; }
              else { value += "x"; conf = "medium"; i += 2; }
              continue;
            }
            if (e === "u" && text[i + 2] === "{") {
              let hex = "", k = i + 3;
              while (k < n && text[k] !== "}" && isHexDigit(text[k] as string)) { hex += text[k]; k++; }
              if (text[k] === "}" && hex.length > 0) {
                const cp = parseInt(hex, 16);
                if (cp <= 0x10ffff) value += String.fromCodePoint(cp);
                else { value += "�"; conf = "medium"; }
                i = k + 1;
              } else { value += "u"; conf = "medium"; i += 2; }
              continue;
            }
            if (isDigit(e)) {
              let digits = "", k = i + 1;
              while (k < n && digits.length < 3 && isDigit(text[k] as string)) { digits += text[k]; k++; }
              const code = parseInt(digits, 10);
              decEscapes++;
              if (code <= 255) value += String.fromCharCode(code);
              else { value += String.fromCharCode(code & 0xff); conf = "medium"; }
              i = k;
              continue;
            }
            value += e; conf = "medium"; i += 2;
            continue;
          }
          if (c === "\r" && text[i + 1] === "\n") { value += "\r\n"; i += 2; continue; }
          value += c; i++;
        }
        if (!closed) {
          conf = "medium";
          errors.push(`unterminated string at line ${startLine}`);
        }
        pushCapped("strings", strings, { value, line: startLine, confidence: conf });
        tokens.push({ kind: "string", value, line: startLine, offset: startOff });
        decimalEscapeCounts.push(decEscapes);
        stringTokenRaw.push(text.slice(startOff, i));
        continue;
      }

      // Identifiers
      if (isIdentStart(ch)) {
        const start = i, startLine = line;
        while (i < n && isIdentPart(text[i] as string)) i++;
        const name = text.slice(start, i);
        tokens.push({ kind: "ident", value: name, line: startLine, offset: start });
        continue;
      }

      // Numbers (not starting an identifier; '.' handled below for .5 too)
      if (isDigit(ch) || (ch === "." && isDigit(text[i + 1] ?? ""))) {
        const start = i, startLine = line;
        let kind: SourceNumber["kind"] = "dec";
        let raw = "";
        let value: number | undefined;
        let intValue: number | undefined;
        if (ch === "0" && (text[i + 1] === "x" || text[i + 1] === "X")) {
          kind = "hex";
          i += 2;
          const hexStart = i;
          while (i < n && isHexDigit(text[i] as string)) i++;
          raw = text.slice(start, i);
          const digits = text.slice(hexStart, i);
          if (digits.length > 13) kind = "large";
          const v = Number(BigInt("0x" + (digits || "0")));
          if (Number.isFinite(v)) value = v;
          if (kind !== "large" && Number.isFinite(v)) intValue = v;
        } else if (ch === "0" && (text[i + 1] === "b" || text[i + 1] === "B")) {
          i += 2;
          while (i < n && (text[i] === "0" || text[i] === "1")) i++;
          raw = text.slice(start, i);
          const digits = raw.slice(2);
          const v = digits ? Number(BigInt("0b" + digits)) : Number.NaN;
          if (Number.isFinite(v)) value = v;
          if (digits.length > 53) kind = "large";
          if (kind !== "large" && Number.isFinite(v)) intValue = v;
        } else {
          let hasDot = false, hasExp = false;
          let intDigits = "";
          while (i < n && isDigit(text[i] as string)) { intDigits += text[i]; i++; }
          if (text[i] === "." && isDigit(text[i + 1] ?? "") && !hasDot) {
            hasDot = true; i++;
            while (i < n && isDigit(text[i] as string)) i++;
          }
          if (text[i] === "e" || text[i] === "E") {
            let k = i + 1;
            if (text[k] === "+" || text[k] === "-") k++;
            if (k < n && isDigit(text[k] as string)) {
              hasExp = true; i = k;
              while (i < n && isDigit(text[i] as string)) i++;
            }
          }
          raw = text.slice(start, i);
          const v = Number(raw);
          if (Number.isFinite(v)) value = v;
          if (hasExp) kind = "sci";
          else if (!hasDot) {
            // Large integer: beyond safe-integer precision.
            try {
              const bi = BigInt(intDigits || "0");
              if (bi > BigInt(Number.MAX_SAFE_INTEGER)) kind = "large";
              else if (Number.isFinite(v)) intValue = v;
            } catch { /* keep dec */ }
          }
        }
        const entry: SourceNumber = { raw, line: startLine, kind };
        if (value !== undefined) entry.value = value;
        pushCapped("numbers", numbers, entry);
        tokens.push(raw.length > 0
          ? { kind: "number", value: raw, line: startLine, offset: start, numValue: value, intValue }
          : { kind: "punct", value: ch, line: startLine, offset: start });
        continue;
      }

      // Concatenation / ellipsis punctuation, else single-char punct.
      if (ch === "." && text[i + 1] === "." && text[i + 2] === ".") {
        tokens.push({ kind: "punct", value: "...", line, offset: i }); i += 3; continue;
      }
      if (ch === "." && text[i + 1] === ".") {
        tokens.push({ kind: "punct", value: "..", line, offset: i }); i += 2; continue;
      }
      if (!/\s/.test(ch)) tokens.push({ kind: "punct", value: ch, line, offset: i });
      bump(ch);
      i++;
    }

    // ---- Token-pattern passes ----
    const concatenations: Concatenation[] = [];
    const remoteNames: LineValue[] = [];
    const requires: RequireTarget[] = [];
    const identCounts = new Map<string, number>();
    for (const t of tokens) {
      if (t.kind === "ident" && !KEYWORDS.has(t.value)) {
        identCounts.set(t.value, (identCounts.get(t.value) ?? 0) + 1);
      }
    }

    const isPunct = (t: Token | undefined, v: string): boolean => !!t && t.kind === "punct" && t.value === v;

    for (let ti = 0; ti < tokens.length; ti++) {
      const t = tokens[ti] as Token;
      // Concatenations: "a" .. "b" [.. "c"]
      if (t.kind === "string" && isPunct(tokens[ti + 1], "..") && tokens[ti + 2]?.kind === "string") {
        const parts: string[] = [t.value];
        let k = ti + 1;
        while (isPunct(tokens[k], "..") && tokens[k + 1]?.kind === "string") {
          parts.push((tokens[k + 1] as Token).value);
          k += 2;
        }
        pushCapped("concatenations", concatenations, { line: t.line, parts });
        ti = k - 1; // consume whole chain; do not re-emit sub-chains
      }
      if (t.kind === "ident" && isPunct(tokens[ti + 1], "(")) {
        const arg = tokens[ti + 2];
        if (t.value === "require" && arg && (arg.kind === "string" || arg.kind === "number")) {
          const target = arg.kind === "string" ? arg.value : (arg.numValue ?? arg.value);
          pushCapped("requires", requires, { target, line: t.line });
        }
        if (t.value === "GetService" && arg?.kind === "string") {
          pushCapped("requires", requires, { target: arg.value, line: t.line });
        }
        if (REMOTE_CALLS.has(t.value) && arg?.kind === "string") {
          pushCapped("remoteNames", remoteNames, { value: arg.value, line: arg.line });
        }
        if ((t.value === "FindFirstChild" || t.value === "WaitForChild" || t.value === "Instance")
          && arg?.kind === "string" && REMOTE_RE.test(arg.value)) {
          pushCapped("remoteNames", remoteNames, { value: arg.value, line: arg.line });
        }
      }
      if (t.kind === "ident" && REMOTE_RE.test(t.value)) {
        pushCapped("remoteNames", remoteNames, { value: t.value, line: t.line });
      }
      if (t.kind === "string" && REMOTE_RE.test(t.value)) {
        // Avoid double-counting a token already flagged as a call argument:
        // both passes may add the same (value,line); de-duplicated below.
        pushCapped("remoteNames", remoteNames, { value: t.value, line: t.line });
      }
    }
    // De-duplicate remoteNames by (value,line), preserving order.
    const seenRemote = new Set<string>();
    const dedupedRemote = remoteNames.filter((r) => {
      const k2 = r.line + ":" + r.value;
      if (seenRemote.has(k2)) return false;
      seenRemote.add(k2);
      return true;
    });
    remoteNames.length = 0;
    remoteNames.push(...dedupedRemote);

    // URLs in string values and comment texts.
    const urls: LineValue[] = [];
    const urlRe = /https?:\/\/[^\s"'`<>\\\]]+/g;
    const scanUrls = (s: string, lineOf: (idx: number) => number): void => {
      urlRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = urlRe.exec(s)) !== null) {
        let v = m[0];
        while (v.length > 0 && /[.,;:!?)\]}]$/.test(v[v.length - 1] as string)) v = v.slice(0, -1);
        if (v.length > 8) pushCapped("urls", urls, { value: v, line: lineOf(m.index) });
        if (m[0].length === 0) break;
      }
    };
    for (const t of tokens) {
      if (t.kind === "string") scanUrls(t.value, (idx) => {
        // Approximate line inside multiline strings by newlines before idx.
        let l = t.line;
        for (let k = 0; k < idx && k < t.value.length; k++) if (t.value[k] === "\n") l++;
        return l;
      });
    }
    for (const c of comments) scanUrls(c.text, () => c.line);

    // Top-N identifiers (deterministic: count desc, then name asc).
    const identCap = Math.min(cap, IDENTIFIERS_CAP);
    const identifiers: SourceIdentifier[] = Array.from(identCounts.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => (b.count - a.count) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .slice(0, identCap);

    // ---- Optional static decoders (flag-gated, literal transforms only) ----
    let decoded: DecodedCandidate[] | undefined;
    if (wantDecode) {
      decoded = [];
      const pushDecoded = (d: DecodedCandidate): void => {
        if (decoded && decoded.length < cap) decoded.push(d);
        else if (!cappedKinds.has("decoded")) { cappedKinds.add("decoded"); errors.push("cap reached for decoded"); }
      };
      // 1) Decimal-escape runs: strings already decoded in strings[]; emit a candidate.
      let strIdx = 0;
      for (const t of tokens) {
        if (t.kind !== "string") continue;
        const cnt = decimalEscapeCounts[strIdx] ?? 0;
        const raw = stringTokenRaw[strIdx] ?? "";
        strIdx++;
        if (cnt >= 4 && isPrintableText(t.value)) {
          pushDecoded({ pattern: "decimal-escapes", line: t.line, decoded: t.value, confidence: "high" });
        }
        void raw;
      }
      // 2) string.char(...) byte lists (+ tracked local alias).
      const aliases = new Map<string, true>();
      for (let ti = 0; ti + 6 < tokens.length; ti++) {
        if (tokens[ti]?.value === "local" && tokens[ti + 1]?.kind === "ident"
          && isPunct(tokens[ti + 2], "=") && tokens[ti + 3]?.value === "string"
          && isPunct(tokens[ti + 4], ".") && tokens[ti + 5]?.value === "char") {
          aliases.set((tokens[ti + 1] as Token).value, true);
        }
      }
      const parseByteList = (openIdx: number): string | undefined => {
        let k = openIdx + 1;
        const bytes: number[] = [];
        if (tokens[k]?.kind !== "number") return undefined;
        while (tokens[k]?.kind === "number") {
          const tk = tokens[k] as Token;
          const iv = tk.intValue;
          if (iv === undefined || iv < 0 || iv > 255) return undefined;
          bytes.push(iv);
          k++;
          if (isPunct(tokens[k], ",")) { k++; continue; }
          break;
        }
        if (!isPunct(tokens[k], ")") || bytes.length < 2) return undefined;
        return String.fromCharCode(...bytes);
      };
      for (let ti = 0; ti < tokens.length; ti++) {
        const t = tokens[ti] as Token;
        if (t.value === "string" && isPunct(tokens[ti + 1], ".") && tokens[ti + 2]?.value === "char"
          && isPunct(tokens[ti + 3], "(")) {
          const dec = parseByteList(ti + 3);
          if (dec !== undefined && isPrintableText(dec)) {
            pushDecoded({ pattern: "string-char", line: t.line, decoded: dec, confidence: "high" });
          }
        } else if (t.kind === "ident" && aliases.has(t.value) && isPunct(tokens[ti + 1], "(")) {
          const dec = parseByteList(ti + 1);
          if (dec !== undefined && isPrintableText(dec)) {
            pushDecoded({ pattern: "string-char-alias", line: t.line, decoded: dec, confidence: "medium" });
          }
        }
      }
      // 3) Base64 / hex blobs (>=16 chars) in string values; printable-only.
      for (const t of tokens) {
        if (t.kind !== "string") continue;
        const v = t.value.trim();
        let emitted = false;
        if (/^(?:[0-9a-fA-F]{2}){8,}$/.test(v)) {
          const dec = Buffer.from(v, "hex").toString("utf8");
          if (isPrintableText(dec)) {
            pushDecoded({ pattern: "hex", line: t.line, decoded: dec, confidence: "medium" });
            emitted = true;
          }
        }
        if (!emitted && /^[A-Za-z0-9+/=_-]{16,}$/.test(v) && !/^[0-9a-fA-F]+$/.test(v)) {
          try {
            const norm = v.replace(/-/g, "+").replace(/_/g, "/");
            const padded = norm + "=".repeat((4 - (norm.length % 4)) % 4);
            if (padded.length % 4 === 0) {
              const dec = Buffer.from(padded, "base64").toString("utf8");
              if (isPrintableText(dec) && dec.length >= 4) {
                pushDecoded({ pattern: "base64", line: t.line, decoded: dec, confidence: "medium" });
              }
            }
          } catch { /* candidate rejected silently */ }
        }
      }
      // 4) IronBrew XOR-table template: detect-only, never executed.
      {
        let ironLine = -1;
        const ibIdx = text.indexOf("IB_INLINING_START");
        if (ibIdx >= 0) ironLine = lineAt(lineStarts, ibIdx);
        else {
          const m = /function\s+xor\s*\(/.exec(text);
          const decStrings = decimalEscapeCounts.filter((c) => c >= 4).length;
          if (m && decStrings >= 2) ironLine = lineAt(lineStarts, m.index);
        }
        if (ironLine > 0) {
          pushDecoded({ pattern: "ironbrew-xor-table", line: ironLine, confidence: "low" });
        }
      }
    }

    const result: SourceAnalysis = {
      stats: { chars: text.length, lines, truncated },
      strings, concatenations, urls, remoteNames, numbers, identifiers,
      requires, comments, errors: [...errors],
    };
    if (decoded !== undefined) result.decoded = decoded;
    return result;
  } catch (err) {
    errors.push(`analyzer error: ${err instanceof Error ? err.message : String(err)}`);
    return empty();
  }
}
