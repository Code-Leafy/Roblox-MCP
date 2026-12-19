// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Static Luau script outline. Pure token-stream analysis: no eval, no
// execution, comments/strings ignored through the lexer, capped output.
// Rules O1-O8 and rename heuristics R1-R8 follow research/present-formats.json.
// Renames are suggestions only: applied is always false, originals retained.
export const DEFAULT_MAX_CHARS = 2_000_000;
export const OUTLINE_CAPS = {
  topLevel: 200,
  functions: 200,
  requires: 200,
  services: 50,
  remoteCalls: 200,
  signals: 200,
  members: 200,
  renames: 100,
} as const;

export interface OutlineOptions {
  includeLoopVars?: boolean;
  scriptPath?: string;
  className?: string;
  maxChars?: number;
}

export type FunctionKind = "local" | "method" | "exported" | "anonymous";
export type ValueKind = "function" | "table" | "require" | "service" | "instance" | "unknown";
export type RemoteMethod = "FireServer" | "InvokeServer" | "FireClient" | "InvokeClient" | "FireAllClients";

export interface OutlineFunction { name: string; line: number; kind: FunctionKind; endLine?: number; }
export interface TopLevelItem {
  kind: "function" | "method" | "local";
  name?: string;
  names?: string[];
  owner?: string;
  colon?: boolean;
  line: number;
  endLine?: number;
  params?: string[];
  valueKind?: ValueKind;
  target?: string;
  heuristic?: true;
}
export interface ExportMember { name: string; memberKind: "function" | "field" | "method"; line: number; valueKind?: ValueKind; params?: number; }
export interface ReturnedTable { line: number; style: "inline" | "named"; members: ExportMember[]; }
export interface OutlineExports { returnedTable: ReturnedTable | null; directReturn?: string; }
export interface OutlineRequire { kind: "require"; target: string; line: number; form: "string" | "number" | "string-require"; assetId?: number; }
export interface OutlineService { kind: "service"; name: string; line: number; alias?: string; }
export interface OutlineRemoteCall {
  receiver: string;
  remote: string;
  method: RemoteMethod;
  line: number;
  direction: "client-to-server" | "server-to-client";
  literalArg?: string;
}
export interface OutlineSignal {
  receiver: string;
  signal: string;
  method: "Connect" | "Once" | "ConnectParallel";
  line: number;
  handlerKind: "inline-function" | "named-reference" | "unknown";
}
export interface OutlineConnect { signal: string; line: number; receiver?: string; method?: string; handlerKind?: string; }
export interface OutlineRename {
  original: string;
  from: string;
  suggested: string | null;
  to: string | null;
  line: number;
  ruleId: string;
  confidence: "heuristic";
  heuristic: true;
  applied: false;
  reason: string;
}
export interface OutlineStats {
  chars: number;
  lines: number;
  topLevelItems: number;
  remoteCalls: number;
  signals: number;
  renames: number;
  outlineTruncated: boolean;
}
export interface ScriptOutline {
  schemaVersion: 1;
  scriptPath: string;
  className: string;
  stats: OutlineStats;
  topLevel: TopLevelItem[];
  functions: OutlineFunction[];
  exports: OutlineExports;
  requires: OutlineRequire[];
  services: OutlineService[];
  remoteCalls: OutlineRemoteCall[];
  signals: OutlineSignal[];
  connects: OutlineConnect[];
  renames: OutlineRename[];
  warnings: string[];
  errors: string[];
}

const KEYWORDS = new Set([
  "and", "break", "continue", "do", "else", "elseif", "end", "export", "false",
  "for", "function", "goto", "if", "in", "local", "nil", "not", "or", "repeat",
  "return", "then", "true", "type", "until", "while",
]);
const GLOBAL_BUILTINS = new Set([
  "game", "script", "workspace", "print", "pairs", "ipairs", "require", "task", "typeof",
  "wait", "spawn", "tick", "os", "math", "string", "table", "select", "tonumber", "tostring",
  "type", "unpack", "next", "assert", "error", "pcall", "xpcall", "setmetatable",
  "getmetatable", "rawget", "rawset", "rawequal", "rawlen", "newproxy", "delay", "warn",
  "Instance", "Vector3", "CFrame", "Color3", "UDim2", "Enum", "shared", "_G", "coroutine",
  "bit32", "utf8", "buffer", "debug", "plugin", "settings", "UserSettings", "workspace",
]);
const REMOTE_METHODS = new Set<string>(["FireServer", "InvokeServer", "FireClient", "InvokeClient", "FireAllClients"]);
const SIGNAL_METHODS = new Set<string>(["Connect", "Once", "ConnectParallel"]);
const KNOWN_EVENTS = [
  "OnClientEvent", "OnServerEvent", "OnServerInvoke", "Touched", "TouchEnded", "Activated",
  "CharacterAdded", "CharacterRemoving", "ChildAdded", "ChildRemoved", "AncestryChanged",
  "MouseButton1Click", "MouseButton1Down", "MouseButton1Up", "InputBegan", "InputEnded",
  "Died", "HealthChanged", "Equipped", "Unequipped", "Triggered", "Stepped", "Heartbeat",
  "RenderStepped",
];

type TokKind = "ident" | "string" | "number" | "punct";
interface Tok {
  kind: TokKind;
  value: string; // ident name, decoded string value, raw number, punct text
  raw: string;
  line: number;
  start: number;
  end: number;
  depth: number;
  braceDepth: number;
  lineStart: boolean;
}

function isDigit(c: string | undefined): boolean { return !!c && c >= "0" && c <= "9"; }
function isHexDigit(c: string | undefined): boolean {
  return !!c && (isDigit(c) || (c >= "a" && c <= "f") || (c >= "A" && c <= "F"));
}
function isIdentStart(c: string | undefined): boolean {
  return !!c && ((c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_");
}
function isIdentPart(c: string | undefined): boolean { return isIdentStart(c) || isDigit(c); }

function tokenize(text: string): Tok[] {
  const toks: Tok[] = [];
  const n = text.length;
  let i = 0;
  let line = 1;
  const push = (kind: TokKind, value: string, raw: string, start: number, end: number, startLine: number): void => {
    toks.push({ kind, value, raw, line: startLine, start, end, depth: 0, braceDepth: 0, lineStart: false });
  };
  while (i < n) {
    const ch = text[i] as string;
    if (ch === "\n") { line++; i++; continue; }
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\f" || ch === "\v") { i++; continue; }

    // Comments
    if (ch === "-" && text[i + 1] === "-") {
      let bodyStart = i + 2;
      let level = -1;
      if (text[bodyStart] === "[") {
        let j = bodyStart + 1, eq = 0;
        while (text[j] === "=") { eq++; j++; }
        if (text[j] === "[") level = eq;
      }
      if (level >= 0) {
        const close = "]" + "=".repeat(level) + "]";
        const closeIdx = text.indexOf(close, bodyStart + level + 2);
        const end = closeIdx === -1 ? n : closeIdx + close.length;
        for (let k = i; k < end; k++) if (text[k] === "\n") line++;
        i = end;
        continue;
      }
      let j = i + 2;
      while (j < n && text[j] !== "\n") j++;
      i = j;
      continue;
    }

    // Long-bracket strings
    if (ch === "[") {
      let j = i + 1, eq = 0;
      while (text[j] === "=") { eq++; j++; }
      if (text[j] === "[") {
        const start = i, startLine = line;
        const contentStart = j + 1;
        const close = "]" + "=".repeat(eq) + "]";
        const closeIdx = text.indexOf(close, contentStart);
        const end = closeIdx === -1 ? n : closeIdx + close.length;
        for (let k = start; k < end; k++) if (text[k] === "\n") line++;
        push("string", closeIdx === -1 ? text.slice(contentStart) : text.slice(contentStart, closeIdx), text.slice(start, end), start, end, startLine);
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
        if (c === "\n") break;
        if (c === "\\") {
          const e = text[i + 1];
          if (e === undefined) { i++; break; }
          if (e === "n") { value += "\n"; i += 2; continue; }
          if (e === "t") { value += "\t"; i += 2; continue; }
          if (e === "r") { value += "\r"; i += 2; continue; }
          if (e === "\n") { value += "\n"; line++; i += 2; continue; }
          if (e === "z") {
            i += 2;
            while (i < n && /\s/.test(text[i] as string)) { if (text[i] === "\n") line++; i++; }
            continue;
          }
          if (isDigit(e)) {
            let digits = "", k = i + 1;
            while (k < n && digits.length < 3 && isDigit(text[k])) { digits += text[k]; k++; }
            value += String.fromCharCode(parseInt(digits, 10) & 0xff);
            i = k; continue;
          }
          if (e === "x") {
            let hex = "", k = i + 2;
            while (k < n && hex.length < 2 && isHexDigit(text[k])) { hex += text[k]; k++; }
            if (hex.length > 0) { value += String.fromCharCode(parseInt(hex, 16)); i = k; }
            else { value += "x"; i += 2; }
            continue;
          }
          if (e === "u" && text[i + 2] === "{") {
            let hex = "", k = i + 3;
            while (k < n && text[k] !== "}" && isHexDigit(text[k])) { hex += text[k]; k++; }
            if (text[k] === "}" && hex.length > 0) {
              const cp = parseInt(hex, 16);
              value += cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
              i = k + 1;
            } else { value += "u"; i += 2; }
            continue;
          }
          value += e; i += 2; continue;
        }
        value += c; i++;
      }
      void closed; // unterminated strings degrade gracefully in outline (never throws)
      push("string", value, text.slice(start, i), start, i, startLine);
      continue;
    }

    // Identifiers
    if (isIdentStart(ch)) {
      const start = i;
      while (i < n && isIdentPart(text[i])) i++;
      const raw = text.slice(start, i);
      push("ident", raw, raw, start, i, line);
      continue;
    }

    // Numbers
    if (isDigit(ch) || (ch === "." && isDigit(text[i + 1]))) {
      const start = i;
      if (ch === "0" && (text[i + 1] === "x" || text[i + 1] === "X")) {
        i += 2; while (i < n && isHexDigit(text[i])) i++;
      } else if (ch === "0" && (text[i + 1] === "b" || text[i + 1] === "B")) {
        i += 2; while (i < n && (text[i] === "0" || text[i] === "1")) i++;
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
      push("number", raw, raw, start, i, line);
      continue;
    }

    // Punctuation
    if ((ch === "." && text[i + 1] === "." && text[i + 2] === ".")) {
      push("punct", "...", "...", i, i + 3, line); i += 3; continue;
    }
    if (ch === "." && text[i + 1] === ".") { push("punct", "..", "..", i, i + 2, line); i += 2; continue; }
    const two = ch + (text[i + 1] ?? "");
    if (two === "==" || two === "~=" || two === "<=" || two === ">=" || two === "::" || two === "+=" || two === "-=" || two === "*=" || two === "/=" || two === "%=" || two === "^=" || two === "..=") {
      push("punct", two, two, i, i + 2, line); i += 2; continue;
    }
    push("punct", ch, ch, i, i + 1, line);
    i++;
  }
  return toks;
}

function annotate(toks: Tok[]): void {
  let depth = 0, brace = 0;
  let prevLine = -1;
  for (const t of toks) {
    if (t.kind === "ident" && (t.value === "end" || t.value === "until" || t.value === "elseif")) {
      if (depth > 0) depth--;
    } else if (t.kind === "punct" && t.value === "}") {
      if (brace > 0) brace--;
    }
    t.depth = depth;
    t.braceDepth = brace;
    t.lineStart = t.line !== prevLine;
    prevLine = t.line;
    if (t.kind === "ident" && (t.value === "function" || t.value === "then" || t.value === "do" || t.value === "repeat")) depth++;
    else if (t.kind === "punct" && t.value === "{") brace++;
  }
}

function collapseWs(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

const isPunct = (t: Tok | undefined, v: string): boolean => !!t && t.kind === "punct" && t.value === v;
const isIdent = (t: Tok | undefined, v?: string): boolean => !!t && t.kind === "ident" && (v === undefined || t.value === v);

// ---- receiver chain extraction (O6/O7) ----
function extractReceiver(toks: Tok[], text: string, lastIdx: number): { text: string; startIdx: number; endIdx: number } | null {
  let j = lastIdx;
  let start = -1;
  while (j >= 0) {
    const t = toks[j] as Tok;
    if (t.kind === "ident" && !KEYWORDS.has(t.value)) {
      start = j; j--;
    } else if (t.kind === "punct" && (t.value === ")" || t.value === "]" || t.value === "}")) {
      const open = t.value === ")" ? "(" : t.value === "]" ? "[" : "{";
      let bal = 0, k = j;
      for (; k >= 0; k--) {
        const tk = toks[k] as Tok;
        if (tk.kind !== "punct") continue;
        if (tk.value === t.value) bal++;
        else if (tk.value === open) { bal--; if (bal === 0) break; }
      }
      if (k < 0) break;
      start = k; j = k - 1;
    } else break;
    if (j >= 0 && toks[j]?.kind === "punct" && (toks[j]?.value === "." || toks[j]?.value === ":")) { j--; continue; }
    break;
  }
  if (start < 0) return null;
  const s = (toks[start] as Tok).start;
  const e = (toks[lastIdx] as Tok).end;
  const raw = collapseWs(text.slice(s, e));
  if (raw.length === 0) return null;
  return { text: raw.slice(0, 80), startIdx: start, endIdx: lastIdx };
}

function collectParams(toks: Tok[], openIdx: number): { params: string[]; closeIdx: number } {
  // openIdx points at "("
  const params: string[] = [];
  let cur = "";
  let bal = 0;
  let k = openIdx + 1;
  for (; k < toks.length; k++) {
    const t = toks[k] as Tok;
    if (t.kind === "punct" && (t.value === "(" || t.value === "{" || t.value === "[")) { bal++; cur += t.raw; continue; }
    if (t.kind === "punct" && (t.value === ")" || t.value === "}" || t.value === "]")) {
      if (t.value === ")" && bal === 0) break;
      bal--; cur += t.raw; continue;
    }
    if (t.kind === "punct" && t.value === "," && bal === 0) {
      if (cur.trim().length > 0) params.push(collapseWs(cur));
      cur = "";
      continue;
    }
    cur += t.raw;
  }
  if (cur.trim().length > 0) params.push(collapseWs(cur));
  return { params: params.slice(0, 8), closeIdx: k };
}

function countParams(toks: Tok[], openIdx: number): number {
  return collectParams(toks, openIdx).params.length;
}

function findMatchingEnd(toks: Tok[], openerIdx: number): number | undefined {
  const openDepth = (toks[openerIdx] as Tok).depth;
  for (let k = openerIdx + 1; k < toks.length; k++) {
    const t = toks[k] as Tok;
    if (t.kind === "ident" && t.value === "end" && t.depth === openDepth) return t.line;
  }
  return undefined;
}

interface ValueInfo { valueKind: ValueKind; target?: string; numeric?: number; literal?: boolean; argIdx?: number; }

// Classify the value expression starting at startIdx (same line / immediate tokens).
function classifyValue(toks: Tok[], text: string, startIdx: number): ValueInfo {
  const t = toks[startIdx];
  if (!t) return { valueKind: "unknown" };
  if (isIdent(t, "function")) return { valueKind: "function" };
  if (isPunct(t, "{")) return { valueKind: "table" };

  // require(...)
  if (isIdent(t, "require") && isPunct(toks[startIdx + 1], "(")) {
    const arg = toks[startIdx + 2];
    if (arg && arg.kind === "string" && (isPunct(toks[startIdx + 3], ")") || isPunct(toks[startIdx + 3], ","))) {
      return { valueKind: "require", target: arg.value, literal: true, argIdx: startIdx + 2 };
    }
    if (arg && arg.kind === "number") {
      const num = Number(arg.raw);
      return { valueKind: "require", target: arg.raw, numeric: Number.isFinite(num) ? num : undefined, literal: true, argIdx: startIdx + 2 };
    }
    // Non-literal chain argument: capture raw chain (e.g. script.Parent.Util)
    let k = startIdx + 2, raw = "";
    let bal = 0;
    for (; k < toks.length; k++) {
      const tk = toks[k] as Tok;
      if (tk.kind === "punct" && (tk.value === "(" || tk.value === "{" || tk.value === "[")) bal++;
      if (tk.kind === "punct" && (tk.value === ")" || tk.value === "}" || tk.value === "]")) {
        if (bal === 0) break;
        bal--;
      }
      if (tk.kind === "punct" && tk.value === "," && bal === 0) break;
      raw += tk.raw;
    }
    const chain = collapseWs(raw);
    return { valueKind: "require", target: chain.length > 0 ? chain.slice(0, 120) : undefined, literal: false };
  }

  // service: contains :GetService("Name") or .GetService("Name") on same line
  for (let k = startIdx; k < toks.length && (toks[k] as Tok).line === t.line; k++) {
    const tk = toks[k] as Tok;
    if (isIdent(tk, "GetService") && k > 0 && (isPunct(toks[k - 1], ":") || isPunct(toks[k - 1], ".")) && isPunct(toks[k + 1], "(")) {
      const arg = toks[k + 2];
      if (arg && arg.kind === "string") return { valueKind: "service", target: arg.value, argIdx: k + 2 };
    }
  }
  // instance: Instance.new("Class")
  if (isIdent(t, "Instance") && isPunct(toks[startIdx + 1], ".") && isIdent(toks[startIdx + 2], "new") && isPunct(toks[startIdx + 3], "(")) {
    const arg = toks[startIdx + 4];
    if (arg && arg.kind === "string") return { valueKind: "instance", target: arg.value, argIdx: startIdx + 4 };
  }
  return { valueKind: "unknown" };
}

// Parse a local name list with optional Luau type annotations starting at idx
// (right after `local`). Returns names and index of "=" (or -1).
function parseLocalNames(toks: Tok[], startIdx: number): { names: { name: string; idx: number }[]; eqIdx: number; afterEq: number } {
  const names: { name: string; idx: number }[] = [];
  let k = startIdx;
  while (k < toks.length) {
    const t = toks[k] as Tok;
    if (t.kind !== "ident" || KEYWORDS.has(t.value)) break;
    names.push({ name: t.value, idx: k });
    k++;
    // optional type annotation `: Type` — skip to "," or "=" at bracket depth 0
    if (isPunct(toks[k], ":")) {
      k++;
      let bal = 0;
      while (k < toks.length) {
        const tk = toks[k] as Tok;
        if (tk.kind === "punct" && (tk.value === "(" || tk.value === "{" || tk.value === "[" || tk.value === "<")) bal++;
        if (tk.kind === "punct" && (tk.value === ")" || tk.value === "}" || tk.value === "]" || tk.value === ">")) bal--;
        if (tk.kind === "punct" && tk.value === "," && bal <= 0) break;
        if (tk.kind === "punct" && tk.value === "=" && bal <= 0) break;
        k++;
      }
    }
    if (isPunct(toks[k], ",")) { k++; continue; }
    break;
  }
  if (isPunct(toks[k], "=")) return { names, eqIdx: k, afterEq: k + 1 };
  return { names, eqIdx: -1, afterEq: -1 };
}

// ---- O4: returned module table parsing ----
function parseTableMembers(toks: Tok[], openIdx: number, cap: number, warnings: string[], truncState: { t: boolean }): { members: ExportMember[]; closeIdx: number } {
  const members: ExportMember[] = [];
  const open = toks[openIdx] as Tok;
  let k = openIdx + 1;
  const valueEnd = (start: number): { end: number; next: number; valueKind: ValueKind; params?: number } => {
    const vt = toks[start];
    let kind: ValueKind = "unknown";
    let params: number | undefined;
    if (isIdent(vt, "function")) {
      kind = "function";
      let p = start + 1;
      // optional function name `function M.foo()` / `function foo()`
      while (p < toks.length && !isPunct(toks[p], "(")) p++;
      if (isPunct(toks[p], "(")) params = countParams(toks, p);
    } else if (isPunct(vt, "{")) kind = "table";
    let bal = 0;
    let j = start;
    for (; j < toks.length; j++) {
      const tk = toks[j] as Tok;
      if (tk.kind === "punct" && (tk.value === "(" || tk.value === "{" || tk.value === "[")) bal++;
      else if (tk.kind === "punct" && (tk.value === ")" || tk.value === "}" || tk.value === "]")) {
        if (bal === 0) break; // enclosing close
        bal--;
      }
      if (bal === 0 && tk.kind === "punct" && (tk.value === "," || tk.value === ";")) break;
      if (bal === 0 && j > start && tk.kind === "punct" && tk.value === "}") break;
    }
    return { end: j - 1, next: j, valueKind: kind, params };
  };
  while (k < toks.length) {
    const tk = toks[k] as Tok;
    if (tk.kind === "punct" && tk.value === "}") return { members, closeIdx: k };
    if (tk.kind === "punct" && (tk.value === "," || tk.value === ";")) { k++; continue; }
    let keyName: string | null = null;
    let keyLine = tk.line;
    // key forms
    if (tk.kind === "ident" && !KEYWORDS.has(tk.value) && isPunct(toks[k + 1], "=")) {
      keyName = tk.value;
      k += 2;
    } else if (isPunct(tk, "[") && toks[k + 1]?.kind === "string" && isPunct(toks[k + 2], "]") && isPunct(toks[k + 3], "=")) {
      keyName = (toks[k + 1] as Tok).value;
      keyLine = (toks[k + 1] as Tok).line;
      k += 4;
    } else {
      // computed key or spread: skip value expression
      if (isPunct(tk, "[")) {
        let bal = 0, j = k;
        for (; j < toks.length; j++) {
          const tj = toks[j] as Tok;
          if (tj.kind === "punct" && (tj.value === "[" || tj.value === "(" || tj.value === "{")) bal++;
          else if (tj.kind === "punct" && (tj.value === "]" || tj.value === ")" || tj.value === "}")) { bal--; if (bal === 0) { j++; break; } }
        }
        if (isPunct(toks[j], "=")) {
          warnings.push(`outline O4: computed table key ignored at line ${tk.line}`);
          k = valueEnd(j + 1).next;
          continue;
        }
        k = j;
        continue;
      }
      // spread / positional: skip expression
      if (isIdent(tk, "function")) {
        // `function key()` style member? not standard table key; skip
        k = valueEnd(k).next;
        continue;
      }
      warnings.push(`outline O4: non-key table entry ignored at line ${tk.line}`);
      const ve = valueEnd(k);
      k = ve.next > k ? ve.next : k + 1;
      continue;
    }
    if (keyName === null) { k++; continue; }
    if (members.length >= cap) {
      truncState.t = true;
      warnings.push(`outline O4: members cap ${cap} reached`);
      // skip value and continue until close to find closeIdx
      k = valueEnd(k).next;
      continue;
    }
    const ve = valueEnd(k);
    const memberKind: ExportMember["memberKind"] = ve.valueKind === "function" ? "function" : "field";
    const m: ExportMember = { name: keyName, memberKind, line: keyLine, valueKind: ve.valueKind };
    if (ve.params !== undefined) m.params = ve.params;
    members.push(m);
    k = ve.next > k ? ve.next : k + 1;
  }
  void open;
  return { members, closeIdx: toks.length - 1 };
}

// ---- rename helpers ----
function isCandidateName(n: string): boolean {
  return /^_*[A-Za-z]$/.test(n) || /^_\d+$/.test(n) || /^_*[a-z]\d+$/.test(n)
    || /^_?0x[0-9a-fA-F]+$/.test(n) || (/^[A-Za-z]\d+[A-Za-z0-9]*$/.test(n) && n.length <= 4);
}
function lastSegment(target: string): string {
  const parts = target.split(/[/.:]/).map((s) => s.trim()).filter((s) => s.length > 0);
  return parts.length > 0 ? (parts[parts.length - 1] as string) : "";
}
function toSnake(s: string): string {
  return s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase().slice(0, 24);
}
function sanitizeIdentPart(s: string): string {
  return s.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 24);
}

interface OccInfo { count: number; firstOffset: number; firstLine: number; unsafe: boolean; }

function emptyOutline(): ScriptOutline {
  return {
    schemaVersion: 1,
    scriptPath: "",
    className: "",
    stats: { chars: 0, lines: 0, topLevelItems: 0, remoteCalls: 0, signals: 0, renames: 0, outlineTruncated: false },
    topLevel: [],
    functions: [],
    exports: { returnedTable: null },
    requires: [],
    services: [],
    remoteCalls: [],
    signals: [],
    connects: [],
    renames: [],
    warnings: [],
    errors: [],
  };
}

export function outlineLuau(source: string, opts?: OutlineOptions): ScriptOutline {
  const out = emptyOutline();
  try {
    if (opts?.scriptPath) out.scriptPath = opts.scriptPath;
    if (opts?.className) out.className = opts.className;
    if (typeof source !== "string") { out.errors.push("input is not a string"); return out; }
    const maxChars = (typeof opts?.maxChars === "number" && Number.isFinite(opts.maxChars) && opts.maxChars >= 0)
      ? Math.floor(opts.maxChars) : DEFAULT_MAX_CHARS;
    let text = source;
    if (source.length > maxChars) {
      text = source.slice(0, maxChars);
      if (text.length > 0) {
        const last = text.charCodeAt(text.length - 1);
        if (last >= 0xd800 && last <= 0xdbff) text = text.slice(0, -1);
      }
      out.warnings.push(`outline O8: input cap ${maxChars} chars reached (truncated)`);
      out.stats.outlineTruncated = true;
    }
    out.stats.chars = text.length;
    out.stats.lines = text.length === 0 ? 0 : text.split("\n").length;

    const toks = tokenize(text);
    annotate(toks);
    const warnings = out.warnings;
    const trunc = { t: out.stats.outlineTruncated };
    const capPush = <T>(arr: T[], item: T, cap: number, passId: string): void => {
      if (arr.length < cap) arr.push(item);
      else {
        trunc.t = true;
        const msg = `outline O8: ${passId} cap ${cap} reached`;
        if (!warnings.includes(msg)) warnings.push(msg);
      }
    };

    // ---------- pass 0: identifier occurrences / safety ----------
    const occ = new Map<string, OccInfo>();
    const allIdents = new Set<string>();
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i] as Tok;
      if (t.kind !== "ident" || KEYWORDS.has(t.value)) continue;
      allIdents.add(t.value);
      let info = occ.get(t.value);
      if (!info) { info = { count: 0, firstOffset: t.start, firstLine: t.line, unsafe: false }; occ.set(t.value, info); }
      info.count++;
      const prev = i > 0 ? toks[i - 1] : undefined;
      const next = i + 1 < toks.length ? toks[i + 1] : undefined;
      // field access / method name: immediately after `.` or `:`
      if (isPunct(prev, ".") || isPunct(prev, ":")) info.unsafe = true;
      if (isPunct(next, "=")) {
        if (t.braceDepth > 0) info.unsafe = true; // table-constructor key
        else {
          // local declaration? scan back on same line for `local` before any `=`
          let isLocalDecl = false;
          for (let k = i - 1; k >= 0; k--) {
            const tk = toks[k] as Tok;
            if (tk.line !== t.line) break;
            if (isPunct(tk, "=") || isPunct(tk, ";")) break;
            if (isIdent(tk, "local")) { isLocalDecl = true; break; }
          }
          if (!isLocalDecl && t.depth === 0 && t.braceDepth === 0) info.unsafe = true; // global assignment / label
        }
      }
    }
    const isSafeCandidate = (name: string): boolean => {
      const info = occ.get(name);
      if (!info) return false;
      if (!isCandidateName(name)) return false;
      if (KEYWORDS.has(name) || GLOBAL_BUILTINS.has(name)) return false;
      if (info.unsafe || info.count > 20) return false;
      return true;
    };

    // ---------- pass 1: top-level declarations (O1/O2/O3) + anonymous functions ----------
    const lastLocalTable = new Map<string, number>(); // name -> table "{" index
    const localDecls: { name: string; line: number; valueKind: ValueKind; target?: string; numeric?: number; declIdx: number; topLevelFunction?: boolean }[] = [];
    const topLevel = out.topLevel;
    const functions = out.functions;

    const emitTop = (item: TopLevelItem, passId: string): void => capPush(topLevel, item, OUTLINE_CAPS.topLevel, passId);
    const emitFn = (fn: OutlineFunction): void => capPush(functions, fn, OUTLINE_CAPS.functions, "O1 functions");
    const topLevelIndex = new Map<string, number>(); // for heuristic flag

    let i = 0;
    while (i < toks.length) {
      const t = toks[i] as Tok;
      if (t.kind === "ident" && t.value === "function") {
        const prev = i > 0 ? toks[i - 1] : undefined;
        const isExprFn = isPunct(prev, "(") || isPunct(prev, "=") || isPunct(prev, ",") || isPunct(prev, "{")
          || isPunct(prev, "[") || isIdent(prev, "return") || isIdent(prev, "and") || isIdent(prev, "or");
        if (isExprFn) {
          let name = "<anonymous>";
          if (isPunct(prev, "=")) {
            const pv = i >= 2 ? toks[i - 2] : undefined;
            const pp = i >= 3 ? toks[i - 3] : undefined;
            if (pv && pv.kind === "ident" && !KEYWORDS.has(pv.value) && (isIdent(pp, "local") || !pp)) name = pv.value;
          }
          emitFn({ name, line: t.line, kind: "anonymous", ...((): { endLine?: number } => { const e = findMatchingEnd(toks, i); return e !== undefined ? { endLine: e } : {}; })() });
          i++;
          continue;
        }
        if (t.depth === 0 && !isIdent(prev, "local") && (t.lineStart || isPunct(prev, ";") || isIdent(prev, "end"))) {
          // O1/O2 named top-level function
          let j = i + 1;
          const chain: { name: string; sep: string | null }[] = [];
          if (toks[j]?.kind === "ident") {
            chain.push({ name: (toks[j] as Tok).value, sep: null });
            j++;
            while ((isPunct(toks[j], ".") || isPunct(toks[j], ":")) && toks[j + 1]?.kind === "ident") {
              chain.push({ name: (toks[j + 1] as Tok).value, sep: (toks[j] as Tok).value });
              j += 2;
            }
          }
          if (chain.length > 0 && isPunct(toks[j], "(")) {
            const { params } = collectParams(toks, j);
            const endLine = findMatchingEnd(toks, i);
            const last = chain[chain.length - 1] as { name: string; sep: string | null };
            if (chain.length === 1) {
              emitTop({ kind: "function", name: last.name, line: t.line, params, ...(endLine !== undefined ? { endLine } : {}) }, "O1 topLevel");
              emitFn({ name: last.name, line: t.line, kind: "exported", ...(endLine !== undefined ? { endLine } : {}) });
            } else {
              const ownerRaw = collapseWs(text.slice((toks[i + 1] as Tok).start, (toks[j - 1] as Tok).start - 1)).replace(/\.$|:$/, "");
              const owner = ownerRaw.slice(0, 80);
              const colon = last.sep === ":";
              emitTop({ kind: "method", name: last.name, owner, colon, line: t.line, ...(endLine !== undefined ? { endLine } : {}) }, "O2 topLevel");
              emitFn({ name: last.name, line: t.line, kind: "method", ...(endLine !== undefined ? { endLine } : {}) });
            }
          }
        }
        i++;
        continue;
      }

      if (t.depth === 0 && isIdent(t, "local")) {
        const nxt = toks[i + 1];
        if (isIdent(nxt, "function") && toks[i + 2]?.kind === "ident") {
          const nameTok = toks[i + 2] as Tok;
          const openIdx = i + 3;
          const params = isPunct(toks[openIdx], "(") ? collectParams(toks, openIdx).params : [];
          const endLine = findMatchingEnd(toks, i + 1);
          emitTop({ kind: "function", name: nameTok.value, line: t.line, params, ...(endLine !== undefined ? { endLine } : {}) }, "O1 topLevel");
          emitFn({ name: nameTok.value, line: t.line, kind: "local", ...(endLine !== undefined ? { endLine } : {}) });
          localDecls.push({ name: nameTok.value, line: t.line, valueKind: "function", declIdx: i + 2, topLevelFunction: true });
          if (topLevel.length > 0) topLevelIndex.set(`${nameTok.value}:${t.line}`, topLevel.length - 1);
          i = i + 2;
          continue;
        }
        const parsed = parseLocalNames(toks, i + 1);
        if (parsed.eqIdx >= 0 && parsed.names.length > 0) {
          const vi = classifyValue(toks, text, parsed.afterEq);
          const item: TopLevelItem = {
            kind: "local",
            names: parsed.names.map((n) => n.name),
            line: t.line,
            valueKind: vi.valueKind,
            ...(vi.target !== undefined ? { target: vi.target } : {}),
          };
          emitTop(item, "O3 topLevel");
          const tlKey = `${parsed.names[0]?.name ?? ""}:${t.line}`;
          if (topLevel.length > 0) topLevelIndex.set(tlKey, topLevel.length - 1);
          for (const n of parsed.names) {
            localDecls.push({ name: n.name, line: t.line, valueKind: vi.valueKind, target: vi.target, numeric: vi.numeric, declIdx: n.idx });
          }
          if (vi.valueKind === "table" && parsed.names[0]) lastLocalTable.set(parsed.names[0].name, parsed.afterEq);
          i++;
          continue;
        }
      }

      // Non-local assignment statement at depth 0: `a, b = <expr>` (O3)
      if (t.depth === 0 && t.braceDepth === 0 && t.lineStart && t.kind === "ident" && !KEYWORDS.has(t.value)) {
        let j = i;
        const names: string[] = [];
        let ok = true;
        while (true) {
          const tj = toks[j];
          if (!tj || tj.kind !== "ident" || KEYWORDS.has(tj.value)) { ok = false; break; }
          names.push(tj.value);
          j++;
          if (isPunct(toks[j], ",")) { j++; continue; }
          break;
        }
        if (ok && names.length > 0 && isPunct(toks[j], "=")) {
          const vi = classifyValue(toks, text, j + 1);
          emitTop({
            kind: "local",
            names,
            line: t.line,
            valueKind: vi.valueKind,
            ...(vi.target !== undefined ? { target: vi.target } : {}),
          }, "O3 topLevel");
          i = j;
          continue;
        }
      }

      // O4: returned module table
      if (t.depth === 0 && isIdent(t, "return")) {
        const nxt = toks[i + 1];
        if (isPunct(nxt, "{")) {
          const res = parseTableMembers(toks, i + 1, OUTLINE_CAPS.members, warnings, trunc);
          if (out.exports.returnedTable === null || out.exports.returnedTable.style === "named") {
            out.exports.returnedTable = { line: t.line, style: "inline", members: res.members.slice(0, OUTLINE_CAPS.members) };
            delete out.exports.directReturn;
          }
        } else if (nxt && nxt.kind === "ident" && lastLocalTable.has(nxt.value)) {
          if (out.exports.returnedTable === null) {
            const tblIdx = lastLocalTable.get(nxt.value) as number;
            const res = parseTableMembers(toks, tblIdx, OUTLINE_CAPS.members, warnings, trunc);
            out.exports.returnedTable = { line: (toks[tblIdx] as Tok).line, style: "named", members: res.members.slice(0, OUTLINE_CAPS.members) };
            delete out.exports.directReturn;
          }
        } else if (nxt && nxt.line === t.line && out.exports.returnedTable === null) {
          let raw = "";
          for (let k = i + 1; k < toks.length && (toks[k] as Tok).line === t.line; k++) raw += (toks[k] as Tok).raw;
          const dr = collapseWs(raw).slice(0, 80);
          if (dr.length > 0) out.exports.directReturn = dr;
        }
      }

      i++;
    }

    // ---------- pass 2: O5 requires + services ----------
    for (let k = 0; k < toks.length; k++) {
      const t = toks[k] as Tok;
      if (t.kind !== "ident") continue;
      const prev = k > 0 ? toks[k - 1] : undefined;
      if (t.value === "require" && isPunct(toks[k + 1], "(") && !isPunct(prev, ".") && !isPunct(prev, ":")) {
        const arg = toks[k + 2];
        const after = toks[k + 3];
        if (arg && (isPunct(after, ")") || isPunct(after, ",") || isPunct(after, ";") === false)) {
          if (arg.kind === "string") {
            const form: OutlineRequire["form"] = arg.value.startsWith("@") ? "string-require" : "string";
            capPush(out.requires, { kind: "require", target: arg.value, line: t.line, form }, OUTLINE_CAPS.requires, "O5 requires");
          } else if (arg.kind === "number") {
            const num = Number(arg.raw);
            const entry: OutlineRequire = { kind: "require", target: arg.raw, line: t.line, form: "number" };
            if (Number.isFinite(num)) entry.assetId = num;
            capPush(out.requires, entry, OUTLINE_CAPS.requires, "O5 requires");
          }
        }
      }
      if (t.value === "GetService" && (isPunct(prev, ":") || isPunct(prev, ".")) && isPunct(toks[k + 1], "(")) {
        const arg = toks[k + 2];
        if (arg && arg.kind === "string") {
          let alias: string | undefined;
          // enclosing `local X = ...` on the same line
          for (let b = k - 1; b >= 0; b--) {
            const tb = toks[b] as Tok;
            if (tb.line !== t.line) break;
            if (isIdent(tb, "local") && toks[b + 1]?.kind === "ident" && !KEYWORDS.has(toks[b + 1]?.value ?? "")) {
              const cand = (toks[b + 1] as Tok).value;
              if (cand !== "function") alias = cand;
              break;
            }
          }
          const entry: OutlineService = { kind: "service", name: arg.value, line: t.line };
          if (alias !== undefined) entry.alias = alias;
          capPush(out.services, entry, OUTLINE_CAPS.services, "O5 services");
        }
      }
    }

    // ---------- pass 3: O6 remote calls + O7 signal connects ----------
    const remoteReceivers: { receiver: string; method: string; line: number; literalArg?: string }[] = [];
    const signalReceivers: { receiver: string; method: string; line: number }[] = [];
    for (let k = 0; k < toks.length; k++) {
      const t = toks[k] as Tok;
      if (t.kind !== "ident") continue;
      const prev = k > 0 ? toks[k - 1] : undefined;
      if (!isPunct(toks[k + 1], "(") || !isPunct(prev, ":")) continue;
      if (REMOTE_METHODS.has(t.value)) {
        const rec = extractReceiver(toks, text, k - 2);
        if (!rec) continue;
        const direction: OutlineRemoteCall["direction"] = (t.value === "FireServer" || t.value === "InvokeServer")
          ? "client-to-server" : "server-to-client";
        const firstArg = toks[k + 2];
        const afterArg = toks[k + 3];
        let literalArg: string | undefined;
        if (firstArg && firstArg.kind === "string" && (isPunct(afterArg, ",") || isPunct(afterArg, ")"))) {
          literalArg = firstArg.value.slice(0, 80);
        }
        const entry: OutlineRemoteCall = {
          receiver: rec.text, remote: rec.text, method: t.value as RemoteMethod, line: t.line, direction,
          ...(literalArg !== undefined ? { literalArg } : {}),
        };
        capPush(out.remoteCalls, entry, OUTLINE_CAPS.remoteCalls, "O6 remoteCalls");
        remoteReceivers.push({ receiver: rec.text, method: t.value, line: t.line, ...(literalArg !== undefined ? { literalArg } : {}) });
        continue;
      }
      if (SIGNAL_METHODS.has(t.value)) {
        const rec = extractReceiver(toks, text, k - 2);
        if (!rec) continue;
        const firstArg = toks[k + 2];
        let handlerKind: OutlineSignal["handlerKind"] = "unknown";
        if (isIdent(firstArg, "function")) handlerKind = "inline-function";
        else if (firstArg && firstArg.kind === "ident" && !KEYWORDS.has(firstArg.value)) handlerKind = "named-reference";
        const entry: OutlineSignal = {
          receiver: rec.text, signal: `${rec.text}:${t.value}`, method: t.value as OutlineSignal["method"], line: t.line, handlerKind,
        };
        capPush(out.signals, entry, OUTLINE_CAPS.signals, "O7 signals");
        out.connects.push({ signal: `${rec.text}:${t.value}`, line: t.line, receiver: rec.text, method: t.value, handlerKind });
        signalReceivers.push({ receiver: rec.text, method: t.value, line: t.line });
      }
    }

    // ---------- pass 4: rename heuristics R1-R8 (suggestions only) ----------
    interface RenameEvent {
      name: string; ruleId: string; line: number; firstOffset: number;
      suggest: (n: number, unique: (base: string) => string) => string | null;
      reason: string; priority: number;
    }
    const events: RenameEvent[] = [];
    const PRIORITY: Record<string, number> = {
      "R1-require": 0, "R2-service": 1, "R5-instance": 2, "R6-function": 3, "R7-table": 4,
      "R3-remote-receiver": 5, "R4-signal-receiver": 6, "R8-loop-var": 7,
    };
    // Check if a function name is passed as first argument to :Connect/:Once/:ConnectParallel
    const passedToConnect = (name: string): boolean => {
      for (let k = 0; k + 3 < toks.length; k++) {
        if (isIdent(toks[k], name) && isPunct(toks[k + 1], ")") && isPunct(toks[k - 1], "(")
          && toks[k - 2]?.kind === "ident" && SIGNAL_METHODS.has(toks[k - 2]?.value ?? "")
          && isPunct(toks[k - 3], ":")) return true;
      }
      return false;
    };

    const seenLocalEvent = new Set<string>();
    for (const d of localDecls) {
      if (seenLocalEvent.has(d.name)) continue;
      if (!isSafeCandidate(d.name)) continue;
      const info = occ.get(d.name) as OccInfo;
      if (d.valueKind === "require") {
        const tgt = d.target ?? "";
        const base = tgt.length > 0 && d.numeric === undefined ? toSnake(lastSegment(tgt)) : "";
        const suggestedBase = base.length > 0 ? `mod_${base}` : `mod_${d.line}`;
        events.push({
          name: d.name, ruleId: "R1-require", line: d.line, firstOffset: info.firstOffset,
          suggest: () => suggestedBase,
          reason: `assigned from require(${tgt || "?"})`, priority: PRIORITY["R1-require"] as number,
        });
        seenLocalEvent.add(d.name);
      } else if (d.valueKind === "service" && d.target) {
        events.push({
          name: d.name, ruleId: "R2-service", line: d.line, firstOffset: info.firstOffset,
          suggest: () => `svc_${sanitizeIdentPart(d.target as string)}`,
          reason: `assigned from GetService(${JSON.stringify(d.target)})`, priority: PRIORITY["R2-service"] as number,
        });
        seenLocalEvent.add(d.name);
      } else if (d.valueKind === "instance" && d.target) {
        events.push({
          name: d.name, ruleId: "R5-instance", line: d.line, firstOffset: info.firstOffset,
          suggest: () => `inst_${sanitizeIdentPart(d.target as string)}`,
          reason: `assigned from Instance.new(${JSON.stringify(d.target)})`, priority: PRIORITY["R5-instance"] as number,
        });
        seenLocalEvent.add(d.name);
      } else if (d.valueKind === "function") {
        const isHandler = passedToConnect(d.name);
        events.push({
          name: d.name, ruleId: "R6-function", line: d.line, firstOffset: info.firstOffset,
          suggest: (n) => `${isHandler ? "handler" : "fn"}_${n}`,
          reason: isHandler ? "function passed as first argument to signal :Connect" : (d.topLevelFunction ? "top-level local function" : "assigned a function expression"),
          priority: PRIORITY["R6-function"] as number,
        });
        seenLocalEvent.add(d.name);
      } else if (d.valueKind === "table") {
        events.push({
          name: d.name, ruleId: "R7-table", line: d.line, firstOffset: info.firstOffset,
          suggest: (n) => `tbl_${n}`,
          reason: "assigned a table literal", priority: PRIORITY["R7-table"] as number,
        });
        seenLocalEvent.add(d.name);
      }
    }
    // R3: remote receivers
    const remoteReceiverUseCount = new Map<string, number>();
    for (const r of remoteReceivers) remoteReceiverUseCount.set(r.receiver, (remoteReceiverUseCount.get(r.receiver) ?? 0) + 1);
    const seenRecvEvent = new Set<string>();
    for (const r of remoteReceivers) {
      if (seenRecvEvent.has(r.receiver)) continue;
      if (!isSafeCandidate(r.receiver)) continue;
      const info = occ.get(r.receiver) as OccInfo;
      const unique = (remoteReceiverUseCount.get(r.receiver) ?? 0) === 1;
      const lit = r.literalArg !== undefined ? sanitizeIdentPart(r.literalArg) : "";
      events.push({
        name: r.receiver, ruleId: "R3-remote-receiver", line: info.firstLine, firstOffset: info.firstOffset,
        suggest: (n) => (unique && lit.length > 0 ? `remote_${lit}` : `remote_${n}`),
        reason: `receiver of :${r.method} remote call`, priority: PRIORITY["R3-remote-receiver"] as number,
      });
      seenRecvEvent.add(r.receiver);
    }
    // R4: signal receivers
    for (const r of signalReceivers) {
      if (seenRecvEvent.has(r.receiver)) continue;
      if (!isSafeCandidate(r.receiver)) continue;
      const info = occ.get(r.receiver) as OccInfo;
      const evt = KNOWN_EVENTS.find((e) => r.receiver.endsWith(e));
      events.push({
        name: r.receiver, ruleId: "R4-signal-receiver", line: info.firstLine, firstOffset: info.firstOffset,
        suggest: (n) => (evt ? `signal_${evt}` : `signal_${n}`),
        reason: `receiver of :${r.method} signal connection`, priority: PRIORITY["R4-signal-receiver"] as number,
      });
      seenRecvEvent.add(r.receiver);
    }
    // R8: loop variables (only when explicitly requested)
    if (opts?.includeLoopVars === true) {
      for (let k = 0; k < toks.length; k++) {
        if (!isIdent(toks[k], "for")) continue;
        const vars: string[] = [];
        let j = k + 1;
        while (toks[j]?.kind === "ident") {
          vars.push((toks[j] as Tok).value);
          j++;
          if (isPunct(toks[j], ",")) { j++; continue; }
          break;
        }
        for (const v of vars) {
          if (seenLocalEvent.has(v) || seenRecvEvent.has(v)) continue;
          if (!isSafeCandidate(v)) continue;
          const info = occ.get(v) as OccInfo;
          events.push({
            name: v, ruleId: "R8-loop-var", line: info.firstLine, firstOffset: info.firstOffset,
            suggest: () => null, reason: "for-loop variable; rename not suggested (highest false-positive risk)",
            priority: PRIORITY["R8-loop-var"] as number,
          });
          seenRecvEvent.add(v);
        }
      }
    }

    // Sort events by first occurrence; first rule match (priority) wins per identifier.
    events.sort((a, b) => (a.firstOffset - b.firstOffset) || (a.priority - b.priority));
    const chosen = new Map<string, RenameEvent>();
    for (const ev of events) {
      const existing = chosen.get(ev.name);
      if (!existing || ev.priority < existing.priority) chosen.set(ev.name, ev);
    }
    const ordered = Array.from(chosen.values()).sort((a, b) => (a.firstOffset - b.firstOffset) || (a.priority - b.priority));
    const counters = new Map<string, number>();
    const usedNames = new Set<string>(allIdents);
    for (const ev of ordered) {
      const pool = ev.ruleId;
      const n = (counters.get(pool) ?? 0) + 1;
      counters.set(pool, n);
      const unique = (base: string): string => {
        let cand = base;
        let suffix = 2;
        while (usedNames.has(cand)) { cand = `${base}_${suffix}`; suffix++; }
        usedNames.add(cand);
        return cand;
      };
      let suggested: string | null = null;
      if (ev.ruleId !== "R8-loop-var") {
        const base = ev.suggest(n, unique);
        suggested = base === null ? null : unique(base);
      }
      if (out.renames.length >= OUTLINE_CAPS.renames) {
        trunc.t = true;
        const msg = `outline O8: renames cap ${OUTLINE_CAPS.renames} reached`;
        if (!warnings.includes(msg)) warnings.push(msg);
        continue;
      }
      out.renames.push({
        original: ev.name, from: ev.name, suggested, to: suggested, line: ev.line, ruleId: ev.ruleId,
        confidence: "heuristic", heuristic: true, applied: false, reason: ev.reason,
      });
    }

    // Mark top-level locals that have a heuristic rename.
    const renamedNames = new Set(out.renames.filter((r) => r.applied === false).map((r) => r.original));
    for (const item of topLevel) {
      if (item.kind === "local" && item.names && item.names.some((n) => renamedNames.has(n))) item.heuristic = true;
    }

    // ---------- stats ----------
    out.stats.topLevelItems = topLevel.length;
    out.stats.remoteCalls = out.remoteCalls.length;
    out.stats.signals = out.signals.length;
    out.stats.renames = out.renames.length;
    out.stats.outlineTruncated = trunc.t;
    return out;
  } catch (err) {
    out.errors.push(`outline error: ${err instanceof Error ? err.message : String(err)}`);
    return out;
  }
}

export const __outlineTesting = { tokenize, annotate };
