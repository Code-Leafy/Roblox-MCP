// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Markdown report export + Mermaid graph rendering from IN-MEMORY payloads.
//
// Pure: no I/O, no live bridge/client calls. Everything is passed in as data.
//
// Markdown (`renderMarkdownReport`):
//   - title (#), optional subtitle, ordered sections with heading (##..######),
//     paragraphs, bullets, numbered items, tables, fenced code blocks, and
//     optional Mermaid diagrams rendered from graph payloads.
//   - Table cells escape backslashes, pipes (`\|`) and newlines (`<br>`);
//     rows are padded/truncated to the column count.
//   - Code fences grow beyond any backtick run present in the code body.
//
// Mermaid (`renderMermaidGraph`):
//   - Emits `graph TD` (or LR) with generated safe node ids (n0, n1, ...) in
//     deterministic sorted raw-id order, quoted sanitized labels, and edges
//     `n0 -->|"label"| n1` / `n0 --> n1` sorted deterministically.
//   - Accepts generic `{ nodes, edges }`, a reference-graph-shaped payload
//     (`byRemote` / `byScript`, Map or record), or an explorer-tree-shaped
//     node (`{ name, class, children }`, optionally wrapped in `{ tree }`).
//   - Labels go through `sanitizeMermaidLabel`: allow-list (letters, digits,
//     space, . : , - + % = / _), so quotes, brackets, braces, pipes, angle
//     brackets, backticks, control chars and newlines are stripped.
//   - Malformed input is tolerated (notes in `%%` comments), never thrown on.
//
// Erasable TypeScript only.

// ---------------------------------------------------------------- Markdown

export interface MarkdownTable {
  columns: readonly string[];
  rows: readonly (readonly unknown[])[];
  align?: readonly ("left" | "center" | "right")[];
}

export interface MarkdownCodeBlock {
  language?: string;
  text: string;
}

export interface MarkdownSection {
  heading?: string;
  level?: 2 | 3 | 4 | 5 | 6;
  paragraphs?: readonly string[];
  bullets?: readonly string[];
  numbered?: readonly string[];
  table?: MarkdownTable;
  code?: MarkdownCodeBlock;
  mermaid?: unknown;
}

export interface MarkdownReportInput {
  title: string;
  subtitle?: string;
  sections?: readonly MarkdownSection[];
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function asString(v: unknown): string {
  if (typeof v === "string") return v;
  if (v === null || v === undefined) return "";
  if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") return String(v);
  try {
    return JSON.stringify(v) ?? "";
  } catch {
    return "";
  }
}

/** Single-line heading/text: collapse CR/LF/control whitespace, trim. */
function inlineText(v: unknown): string {
  return asString(v)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Escape a value for a Markdown table cell (pipes, backslashes, newlines). */
export function escapeMarkdownTableCell(value: unknown): string {
  const s = asString(value)
    .replace(/\r\n|\r|\n/g, "<br>")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|");
  return s;
}

function renderTable(table: unknown): string[] {
  if (!isPlainRecord(table)) return [];
  const columnsRaw = table["columns"];
  if (!Array.isArray(columnsRaw) || columnsRaw.length === 0) return [];
  const columns = columnsRaw.map((c) => escapeMarkdownTableCell(c));
  const alignRaw = Array.isArray(table["align"]) ? (table["align"] as unknown[]) : [];
  const sep = columns.map((_, i) => {
    const a = alignRaw[i];
    if (a === "center") return ":---:";
    if (a === "right") return "---:";
    return "---";
  });
  const lines: string[] = [];
  lines.push(`| ${columns.join(" | ")} |`);
  lines.push(`| ${sep.join(" | ")} |`);
  const rowsRaw = table["rows"];
  if (Array.isArray(rowsRaw)) {
    for (const row of rowsRaw) {
      const cells: unknown[] = Array.isArray(row) ? row : [row];
      const padded: string[] = [];
      for (let i = 0; i < columns.length; i++) {
        padded.push(escapeMarkdownTableCell(i < cells.length ? cells[i] : ""));
      }
      lines.push(`| ${padded.join(" | ")} |`);
    }
  }
  return lines;
}

function renderCode(code: unknown): string[] {
  if (!isPlainRecord(code)) return [];
  const rawText = typeof code["text"] === "string" ? code["text"] : asString(code["text"]);
  const text = rawText.replace(/\r\n/g, "\n").replace(/\n+$/, "");
  let longestRun = 0;
  for (const m of text.matchAll(/`+/g)) {
    if (m[0].length > longestRun) longestRun = m[0].length;
  }
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  const langRaw = typeof code["language"] === "string" ? code["language"] : "";
  const lang = langRaw.replace(/[^A-Za-z0-9_+-]/g, "");
  return [lang ? `${fence}${lang}` : fence, text, fence];
}

function renderSection(section: unknown): string[] {
  if (!isPlainRecord(section)) return [];
  const blocks: string[] = [];

  const heading = section["heading"];
  if (typeof heading === "string" && heading.trim() !== "") {
    const levelRaw = section["level"];
    const level =
      typeof levelRaw === "number" && Number.isInteger(levelRaw) && levelRaw >= 2 && levelRaw <= 6
        ? levelRaw
        : 2;
    blocks.push(`${"#".repeat(level)} ${inlineText(heading)}`);
  }

  const paragraphs = section["paragraphs"];
  if (Array.isArray(paragraphs)) {
    for (const p of paragraphs) {
      const text = asString(p).replace(/\r\n/g, "\n").trim();
      if (text !== "") blocks.push(text);
    }
  }

  const bullets = section["bullets"];
  if (Array.isArray(bullets)) {
    const lines: string[] = [];
    for (const b of bullets) {
      const text = inlineText(b);
      if (text !== "") lines.push(`- ${text}`);
    }
    if (lines.length > 0) blocks.push(lines.join("\n"));
  }

  const numbered = section["numbered"];
  if (Array.isArray(numbered)) {
    const lines: string[] = [];
    let n = 0;
    for (const item of numbered) {
      const text = inlineText(item);
      if (text !== "") {
        n++;
        lines.push(`${n}. ${text}`);
      }
    }
    if (lines.length > 0) blocks.push(lines.join("\n"));
  }

  const table = renderTable(section["table"]);
  if (table.length > 0) blocks.push(table.join("\n"));

  const code = renderCode(section["code"]);
  if (code.length > 0) blocks.push(code.join("\n"));

  const mermaid = section["mermaid"];
  if (mermaid !== undefined) {
    const rendered = renderMermaidGraph(mermaid);
    blocks.push(["```mermaid", rendered, "```"].join("\n"));
  }

  return blocks;
}

/** Render a Markdown report document. Deterministic; never throws. */
export function renderMarkdownReport(input: MarkdownReportInput): string {
  if (!isPlainRecord(input)) return "";
  const blocks: string[] = [];
  const title = inlineText(input.title);
  blocks.push(`# ${title !== "" ? title : "Report"}`);
  const subtitle = inlineText(input.subtitle);
  if (subtitle !== "") blocks.push(subtitle);
  const sections = input.sections;
  if (Array.isArray(sections)) {
    for (const section of sections) {
      const rendered = renderSection(section);
      if (rendered.length > 0) blocks.push(rendered.join("\n\n"));
    }
  }
  return blocks.join("\n\n") + "\n";
}

// ---------------------------------------------------------------- Mermaid

export interface MermaidRenderOptions {
  direction?: "TD" | "LR";
  /** Max label length after sanitization (default 80). */
  maxLabelLength?: number;
  /** Max nodes emitted (default 500). */
  maxNodes?: number;
}

const LABEL_ALLOWED_RE = /[^\p{L}\p{N} _.:,\-+%=/]/gu;
const DEFAULT_LABEL_MAX = 80;
const DEFAULT_MAX_NODES = 500;

/**
 * Sanitize a Mermaid label: allow letters/digits/space/`.:,-+%=/_` only, so
 * quotes, brackets, braces, pipes, angle brackets, backticks, semicolons,
 * hashes, control chars and newlines are removed. Whitespace collapses;
 * oversize labels truncate with "...".
 */
export function sanitizeMermaidLabel(value: unknown, maxLength: number = DEFAULT_LABEL_MAX): string {
  const cap =
    typeof maxLength === "number" && Number.isFinite(maxLength) && maxLength >= 1
      ? Math.floor(maxLength)
      : DEFAULT_LABEL_MAX;
  const cleaned = asString(value)
    .replace(/[\r\n\t\u0000-\u001f\u007f]+/g, " ")
    .replace(LABEL_ALLOWED_RE, " ")
    .replace(/\s+/g, " ")
    .replace(/\s+([:,])/g, "$1")
    .trim();
  if (cleaned.length <= cap) return cleaned;
  if (cap <= 3) return cleaned.slice(0, cap);
  return cleaned.slice(0, cap - 3).trimEnd() + "...";
}

interface RawGraph {
  /** raw key -> raw label */
  nodes: Map<string, string>;
  edges: Array<{ from: string; to: string; label: string }>;
  notes: string[];
}

function firstString(...vals: unknown[]): string {
  for (const v of vals) {
    if (typeof v === "string" && v.trim() !== "") return v;
  }
  return "";
}

function emptyGraph(): RawGraph {
  return { nodes: new Map(), edges: [], notes: [] };
}

function addNode(g: RawGraph, key: string, label: string): void {
  if (!g.nodes.has(key)) g.nodes.set(key, label !== "" ? label : key);
}

function addEdge(g: RawGraph, from: string, to: string, label: string, maxNodes: number): void {
  if (from === "" || to === "") return;
  if (!g.nodes.has(from)) {
    if (g.nodes.size >= maxNodes) return;
    g.nodes.set(from, from);
  }
  if (!g.nodes.has(to)) {
    if (g.nodes.size >= maxNodes) return;
    g.nodes.set(to, to);
  }
  g.edges.push({ from, to, label });
}

function graphFromGeneric(input: Record<string, unknown>, maxNodes: number, notes: string[]): RawGraph {
  const g = emptyGraph();
  g.notes = notes;
  const rawNodes = Array.isArray(input["nodes"]) ? (input["nodes"] as unknown[]) : [];
  const rawEdges = Array.isArray(input["edges"]) ? (input["edges"] as unknown[]) : [];
  let skipped = 0;

  for (const item of rawNodes) {
    if (g.nodes.size >= maxNodes) {
      skipped++;
      continue;
    }
    if (typeof item === "string") {
      addNode(g, item, item);
      continue;
    }
    if (!isPlainRecord(item)) {
      skipped++;
      continue;
    }
    const key = firstString(item["id"], item["path"], item["key"], item["name"]);
    if (key === "") {
      skipped++;
      continue;
    }
    const label = firstString(
      item["label"],
      item["name"],
      item["className"],
      item["class"],
      item["title"],
      item["path"],
      item["id"],
      key,
    );
    addNode(g, key, label);
  }
  if (skipped > 0) g.notes.push(`%% skipped ${skipped} node(s)`);

  let badEdges = 0;
  for (const item of rawEdges) {
    if (!isPlainRecord(item)) {
      badEdges++;
      continue;
    }
    const from = firstString(item["from"], item["source"], item["src"], item["parent"]);
    const to = firstString(item["to"], item["target"], item["dst"], item["child"]);
    if (from === "" || to === "") {
      badEdges++;
      continue;
    }
    const label = firstString(item["label"], item["method"], item["kind"], item["type"]);
    addEdge(g, from, to, label, maxNodes);
  }
  if (badEdges > 0) g.notes.push(`%% skipped ${badEdges} invalid edge(s)`);
  return g;
}

function entryList(value: unknown): Array<[string, unknown]> {
  if (value instanceof Map) {
    const out: Array<[string, unknown]> = [];
    for (const [k, v] of value.entries()) out.push([String(k), v]);
    out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return out;
  }
  if (isPlainRecord(value)) {
    return Object.entries(value).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  }
  return [];
}

function graphFromReferenceGraph(input: Record<string, unknown>, maxNodes: number, notes: string[]): RawGraph {
  const g = emptyGraph();
  g.notes = notes;
  const byRemote = input["byRemote"];
  const byScript = input["byScript"];
  const hasByRemote = byRemote instanceof Map || isPlainRecord(byRemote);
  const hasByScript = byScript instanceof Map || isPlainRecord(byScript);
  if (!hasByRemote && !hasByScript) {
    g.notes.push("%% reference graph payload has neither byRemote nor byScript");
    return g;
  }

  let skippedCalls = 0;
  if (hasByRemote) {
    for (const [remoteKey, callsRaw] of entryList(byRemote)) {
      if (g.nodes.size >= maxNodes) break;
      if (!Array.isArray(callsRaw)) continue;
      const remoteName = remoteKey;
      const remoteNodeKey = `remote:${remoteName}`;
      addNode(g, remoteNodeKey, remoteName);
      for (const call of callsRaw) {
        if (!isPlainRecord(call)) {
          skippedCalls++;
          continue;
        }
        const script = firstString(call["script"], call["scriptPath"], call["path"]);
        if (script === "") {
          skippedCalls++;
          continue;
        }
        const name = firstString(call["remoteName"], remoteName);
        const targetKey = `remote:${name}`;
        addNode(g, `script:${script}`, script);
        addNode(g, targetKey, name);
        const method = firstString(call["method"], call["kind"]);
        addEdge(g, `script:${script}`, targetKey, method, maxNodes);
      }
    }
  }

  if (hasByScript) {
    for (const [scriptKey, refRaw] of entryList(byScript)) {
      if (g.nodes.size >= maxNodes) break;
      if (!isPlainRecord(refRaw)) continue;
      const scriptNodeKey = `script:${scriptKey}`;
      addNode(g, scriptNodeKey, scriptKey);
      const calls = Array.isArray(refRaw["calls"]) ? (refRaw["calls"] as unknown[]) : [];
      for (const call of calls) {
        if (!isPlainRecord(call)) {
          skippedCalls++;
          continue;
        }
        const name = firstString(call["remoteName"], call["remote"]);
        if (name === "") {
          skippedCalls++;
          continue;
        }
        const targetKey = `remote:${name}`;
        addNode(g, targetKey, name);
        const method = firstString(call["method"], call["kind"]);
        addEdge(g, scriptNodeKey, targetKey, method, maxNodes);
      }
      const requires = Array.isArray(refRaw["requires"]) ? (refRaw["requires"] as unknown[]) : [];
      for (const req of requires) {
        if (!isPlainRecord(req)) continue;
        const target = firstString(req["target"]);
        if (target === "") continue;
        const targetKey = `require:${target}`;
        addNode(g, targetKey, target);
        addEdge(g, scriptNodeKey, targetKey, "require", maxNodes);
      }
    }
  }

  if (skippedCalls > 0) g.notes.push(`%% skipped ${skippedCalls} malformed call(s)`);
  return g;
}

function graphFromExplorerTree(input: Record<string, unknown>, maxNodes: number, notes: string[]): RawGraph {
  const g = emptyGraph();
  g.notes = notes;
  let root: unknown = input;
  if (!Array.isArray(input["children"]) && !("name" in input) && !("class" in input)) {
    if (input["tree"] !== undefined) root = input["tree"];
    else if (input["root"] !== undefined) root = input["root"];
  }
  if (!isPlainRecord(root)) {
    g.notes.push("%% explorer payload is not a tree node");
    return g;
  }

  let truncated = false;
  const visited = new Set<object>();
  const walk = (nodeRaw: unknown, parentKey: string, labelPath: string, depth: number): void => {
    if (truncated) return;
    if (!isPlainRecord(nodeRaw)) return;
    if (visited.has(nodeRaw)) return;
    if (depth > 200) {
      g.notes.push("%% tree depth limit reached");
      return;
    }
    visited.add(nodeRaw);
    if (g.nodes.size >= maxNodes) {
      truncated = true;
      return;
    }
    const name = firstString(nodeRaw["name"], nodeRaw["label"]);
    const cls = firstString(nodeRaw["className"], nodeRaw["class"]);
    const path = firstString(nodeRaw["path"]);
    const key = path !== "" ? path : parentKey + "/" + (name !== "" ? name : `#${g.nodes.size}`);
    const label = firstString(nodeRaw["label"], name !== "" && cls !== "" ? `${name}: ${cls}` : name, cls, path, key);
    addNode(g, key, label);
    if (parentKey !== "") addEdge(g, parentKey, key, "", maxNodes);
    const children = nodeRaw["children"];
    if (Array.isArray(children)) {
      for (const child of children) {
        if (truncated) break;
        walk(child, key, labelPath !== "" ? `${labelPath}/${name || key}` : name || key, depth + 1);
      }
    }
  };

  walk(root, "", "", 0);
  if (truncated) g.notes.push(`%% truncated: node limit ${maxNodes} reached`);
  return g;
}

function looksLikeExplorerTree(input: Record<string, unknown>): boolean {
  if (Array.isArray(input["children"])) return true;
  if ("tree" in input || "root" in input) return !Array.isArray(input["nodes"]) && !Array.isArray(input["edges"]);
  return ("name" in input || "class" in input || "className" in input) && !Array.isArray(input["nodes"]);
}

function buildRawGraph(input: unknown, maxNodes: number): RawGraph {
  const notes: string[] = [];
  if (input instanceof Map) {
    // Map passed directly: treat as byRemote-shaped map.
    return graphFromReferenceGraph({ byRemote: input }, maxNodes, notes);
  }
  if (isPlainRecord(input)) {
    if ("byRemote" in input || "byScript" in input) {
      return graphFromReferenceGraph(input, maxNodes, notes);
    }
    if (Array.isArray(input["nodes"]) || Array.isArray(input["edges"])) {
      return graphFromGeneric(input, maxNodes, notes);
    }
    if (looksLikeExplorerTree(input)) {
      return graphFromExplorerTree(input, maxNodes, notes);
    }
    return graphFromGeneric(input, maxNodes, notes);
  }
  if (Array.isArray(input)) {
    // Bare node list.
    return graphFromGeneric({ nodes: input, edges: [] }, maxNodes, notes);
  }
  return emptyGraph();
}

/**
 * Render a Mermaid flowchart from generic, reference-graph or explorer-tree
 * shaped payloads. Deterministic; never throws.
 */
export function renderMermaidGraph(input: unknown, opts?: MermaidRenderOptions): string {
  const direction = opts?.direction === "LR" ? "LR" : "TD";
  const maxLabelLength =
    typeof opts?.maxLabelLength === "number" && Number.isFinite(opts.maxLabelLength) && opts.maxLabelLength >= 1
      ? Math.floor(opts.maxLabelLength)
      : DEFAULT_LABEL_MAX;
  const maxNodes =
    typeof opts?.maxNodes === "number" && Number.isFinite(opts.maxNodes) && opts.maxNodes >= 0
      ? Math.floor(opts.maxNodes)
      : DEFAULT_MAX_NODES;

  const g = buildRawGraph(input, maxNodes);
  const keys = Array.from(g.nodes.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const idFor = new Map<string, string>();
  keys.forEach((key, i) => idFor.set(key, `n${i}`));

  const lines: string[] = [`graph ${direction}`];
  for (const note of g.notes) lines.push(`  ${note}`);
  for (const key of keys) {
    const rawLabel = g.nodes.get(key) ?? key;
    let label = sanitizeMermaidLabel(rawLabel, maxLabelLength);
    if (label === "") label = sanitizeMermaidLabel(key, maxLabelLength);
    if (label === "") label = "node";
    lines.push(`  ${idFor.get(key) as string}["${label}"]`);
  }

  const seenEdges = new Set<string>();
  const edgeLines: Array<{ sortKey: string; line: string }> = [];
  for (const edge of g.edges) {
    const a = idFor.get(edge.from);
    const b = idFor.get(edge.to);
    if (a === undefined || b === undefined) continue;
    const label = sanitizeMermaidLabel(edge.label, maxLabelLength);
    const line = label !== "" ? `  ${a} -->|"${label}"| ${b}` : `  ${a} --> ${b}`;
    if (seenEdges.has(line)) continue;
    seenEdges.add(line);
    edgeLines.push({ sortKey: `${a}\u0000${b}\u0000${label}`, line });
  }
  edgeLines.sort((x, y) => (x.sortKey < y.sortKey ? -1 : x.sortKey > y.sortKey ? 1 : 0));
  for (const e of edgeLines) lines.push(e.line);

  return lines.join("\n");
}
