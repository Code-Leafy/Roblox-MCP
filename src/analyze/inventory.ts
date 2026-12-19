// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Remotes + scripts inventory presentation (pure TS, no I/O, never throws).
// Pins from research/present-formats.json inventory{}:
//  - remote group key `${service}|${folder}|${class}`; class order
//    RemoteEvent, UnreliableRemoteEvent, RemoteFunction, BindableEvent,
//    BindableFunction (Unreliable is first-class, counted separately).
//  - service = first path segment ('' when directly under game root);
//    folder = segments between service and the item, '/' in a name -> '\/'.
//  - script vpath `game://<Service>/<Folder>/<Name>`, RFC3986 %-encoded
//    segments (dot raw, trailing [k] duplicate suffix kept raw).
//  - deterministic sort: SERVICE_ORDER then alpha for services, '' folder
//    first, pinned class order; items name.toLowerCase() asc then path asc.
// Tolerates strings, {name,path,class|className} variants, explicit
// service/folder/parentPath fields, loader dotted paths, and nested
// tree payloads (children flattened recursively). Malformed entries are
// skipped and counted in errors[].

export interface RemoteItem { name: string; path: string; className: string }
export interface RemoteGroup {
  key: string; service: string; folderPath: string; className: string;
  count: number; remotes: RemoteItem[];
}
export interface RemoteInventory {
  groups: RemoteGroup[]; total: number; byClass: Record<string, number>;
  truncated: boolean; errors: string[];
}
export interface ScriptFile {
  vpath: string; name: string; className: string; parentPath: string;
  sourceAvailable: boolean; sourceSize?: number;
}
export interface ScriptInventory {
  files: ScriptFile[]; byParent: Record<string, number>; total: number;
  truncated: boolean; errors: string[];
}
export interface InventoryRenderOptions { format?: "markdown" | "text"; maxChars?: number }

export const REMOTE_CLASSES: readonly string[] = [
  "RemoteEvent", "UnreliableRemoteEvent", "RemoteFunction", "BindableEvent", "BindableFunction",
];
export const SCRIPT_CLASSES: readonly string[] = ["Script", "LocalScript", "ModuleScript"];
const SERVICE_ORDER: readonly string[] = [
  "Workspace", "Players", "Lighting", "MaterialService", "ReplicatedFirst",
  "ReplicatedStorage", "ServerScriptService", "ServerStorage", "StarterGui",
  "StarterPack", "StarterPlayer", "Teams", "SoundService", "Chat",
  "TextChatService", "LocalizationService", "TestService",
];
const MAX_ITEMS = 10000;
const DEFAULT_REMOTE_CHARS = 5000; // report{} remotes section budget
const DEFAULT_SCRIPT_CHARS = 3500; // report{} scripts section budget
const HARD_MAX_CHARS = 48000;

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function cmp(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }
function cmpLower(a: string, b: string): number { return cmp(a.toLowerCase(), b.toLowerCase()); }
function strField(o: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) { const v = o[k]; if (typeof v === "string" && v.length > 0) return v; }
  return undefined;
}
function classOf(o: Record<string, unknown>): string {
  return strField(o, ["class", "className", "ClassName", "Class", "type", "kind"]) ?? "";
}
function nameOf(o: Record<string, unknown>): string | undefined {
  return strField(o, ["name", "Name", "label"]);
}

// --- segment encoding -------------------------------------------------------
const SUFFIX_RE = /^(.*?)(\[\d+\])$/;
function encodeSegment(seg: string): string {
  const m = SUFFIX_RE.exec(seg);
  const base = m ? m[1]! : seg;
  const suf = m ? m[2]! : "";
  const enc = encodeURIComponent(base).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));
  return enc + suf;
}
function decodeSegment(seg: string): string {
  try { return decodeURIComponent(seg); } catch { return seg; }
}
function stripSuffix(seg: string): string {
  const m = SUFFIX_RE.exec(seg); return m ? m[1]! : seg;
}
function toVpath(segments: string[]): string {
  if (segments.length === 0) return "game://";
  return "game://" + segments.map(encodeSegment).join("/");
}

// Split a loader dotted path on '.' outside ["..."] quoted segments.
function splitDotted(path: string): string[] {
  const out: string[] = []; let cur = ""; let quoted = false;
  for (let i = 0; i < path.length; i++) {
    const c = path[i]!;
    if (quoted) {
      if (c === "\\" && i + 1 < path.length) { cur += path[++i]; continue; }
      if (c === '"') { quoted = false; continue; }
      cur += c; continue;
    }
    if (c === '"') { quoted = true; continue; }
    if (c === ".") { out.push(cur); cur = ""; continue; }
    cur += c;
  }
  out.push(cur);
  // Quoted form Name["a.b"] arrives here as Name[a.b] with quotes removed
  // by the scan above only when quote starts a segment body; normalize:
  return out.map((s) => s.replace(/\[([^\]]*)\]$/, (m, inner) => (SUFFIX_RE.test(m) && /^\d+$/.test(inner) ? m : `[${inner}]`)));
}

// Parse any path-ish string into decoded segments (without 'game' root).
function parsePath(raw: string): string[] {
  const s = raw.trim();
  if (s === "" || s === "game" || s === "game://" || s === "game:/") return [];
  if (s.startsWith("game://")) {
    return s.slice("game://".length).split("/").filter((x) => x.length > 0).map(decodeSegment);
  }
  if (s.startsWith("game:/")) {
    return s.slice("game:/".length).split("/").filter((x) => x.length > 0).map(decodeSegment);
  }
  if (s.startsWith("game.")) {
    return splitDotted(s.slice("game.".length)).filter((x) => x.length > 0);
  }
  if (s.includes("/")) {
    return s.split("/").map((x) => decodeSegment(x.replace(/\\\//g, "/")));
  }
  if (s.includes(".")) {
    const parts = splitDotted(s).filter((x) => x.length > 0);
    // A bare name containing a dot (e.g. "Door.Foo") is ambiguous with a
    // dotted path; treat multi-part as a path (loader form is canonical).
    return parts;
  }
  return [decodeSegment(s)];
}

function folderString(folderSegs: string[]): string {
  return folderSegs.map((x) => x.replace(/\//g, "\\/")).join("/");
}

// Segments from explicit service/folder/parent fields, or undefined.
function explicitSegments(o: Record<string, unknown>): string[] | undefined {
  const service = strField(o, ["service", "Service"]);
  const folderRaw = strField(o, ["folderPath", "folder", "Folder", "folder_path"]);
  const parentRaw = o["parentPath"] ?? o["parent_path"] ?? o["parent"];
  let base: string[] | undefined;
  if (typeof parentRaw === "string" && parentRaw.length > 0) {
    // A parent path is a prefix (service+folder), not including the item.
    base = parsePath(parentRaw);
  } else if (isObj(parentRaw)) {
    base = explicitSegments(parentRaw);
    if (!base) {
      const pn = nameOf(parentRaw);
      const pp = strField(parentRaw, ["path", "vpath", "instancePath"]);
      base = pp ? parsePath(pp) : pn ? [pn] : [];
    }
  }
  if (service !== undefined || folderRaw !== undefined) {
    const segs: string[] = [];
    if (service) segs.push(service);
    if (folderRaw) {
      if (folderRaw.startsWith("game://") || folderRaw.startsWith("game.")) {
        const fs = parsePath(folderRaw);
        // If service also given, folder path may already include it; prefer path form.
        return service ? [...fs] : fs;
      }
      segs.push(...folderRaw.split("/").map((x) => x.replace(/\\\//g, "/")).filter((x) => x.length > 0));
    }
    return segs;
  }
  return base;
}

// --- flattening -------------------------------------------------------------
interface FlatItem {
  name: string; className: string; segments: string[]; raw: Record<string, unknown> | null; index: number;
}
interface Ctx { errors: string[]; truncated: boolean; items: FlatItem[]; counter: number }

function rawPathOf(o: Record<string, unknown>): string | undefined {
  return strField(o, ["path", "vpath", "instancePath", "fullPath"]);
}

function unwrapInput(input: unknown, wrappedKeys: string[], ctx: Ctx): unknown[] {
  if (Array.isArray(input)) return input;
  if (isObj(input)) {
    if (input["truncated"] === true) ctx.truncated = true;
    for (const k of wrappedKeys) {
      const v = input[k];
      if (Array.isArray(v)) return v;
    }
    if (Array.isArray(input["children"])) return [input];
    // Single entry object.
    return [input];
  }
  if (input === null || input === undefined) return [];
  ctx.errors.push("input is not an array or object; treated as empty");
  return [];
}

function visit(entry: unknown, ancestry: string[], isTop: boolean, forcedSeg: string | undefined, ancestors: Set<object>, ctx: Ctx, accepted: Set<string>): void {
  if (ctx.items.length >= MAX_ITEMS) { ctx.truncated = true; return; }
  if (typeof entry === "string") {
    const segs = parsePath(entry);
    if (segs.length === 0) { ctx.errors.push("skipped empty string entry"); return; }
    const name = stripSuffix(segs[segs.length - 1]!);
    if (!name) { ctx.errors.push("skipped string entry with empty name"); return; }
    ctx.items.push({ name, className: "", segments: segs, raw: null, index: ctx.counter++ });
    return;
  }
  if (Array.isArray(entry)) {
    for (const e of entry) visit(e, ancestry, isTop, undefined, ancestors, ctx, accepted);
    return;
  }
  if (!isObj(entry)) { ctx.errors.push("skipped malformed entry (not an object or string)"); return; }
  if (ancestors.has(entry)) { ctx.errors.push("skipped cyclic entry"); return; }
  if (entry["truncated"] === true) ctx.truncated = true;

  const className = classOf(entry);
  const pathRaw = rawPathOf(entry);
  const explicit = explicitSegments(entry);
  let name = nameOf(entry);
  let segments: string[] | undefined;

  if (pathRaw !== undefined) segments = parsePath(pathRaw);
  if (segments && segments.length > 0 && !name) name = stripSuffix(segments[segments.length - 1]!);

  const isDmRoot = className === "DataModel" || ((name === "game" || name === "DataModel") && (pathRaw === "" || pathRaw === undefined) && Array.isArray(entry["children"]));
  if (isDmRoot) segments = [];

  if (!segments || segments.length === 0) {
    if (isDmRoot) {
      segments = [];
    } else if (explicit && explicit.length > 0) {
      segments = name ? [...explicit, name] : [...explicit];
    } else if (name) {
      segments = forcedSeg !== undefined ? [...ancestry, forcedSeg] : [...ancestry, name];
    } else {
      segments = [...ancestry];
    }
  } else if (forcedSeg !== undefined && !pathRaw) {
    // explicit/ancestry already handled; forced only for ancestry-built paths
    segments = [...ancestry, forcedSeg];
  }

  const childrenRaw = entry["children"] ?? entry["descendants"];
  const childrenArr: unknown[] | undefined = Array.isArray(childrenRaw) ? childrenRaw : undefined;
  if (childrenRaw !== undefined && childrenArr === undefined) ctx.errors.push("children is not an array; ignored");

  const hasClass = className.length > 0;
  const isAccepted = accepted.has(className);
  const isLeaf = !childrenArr || childrenArr.length === 0;
  if (!isDmRoot && segments.length === 0 && isLeaf) {
    ctx.errors.push("skipped entry without a usable name or path");
    return;
  }
  const collect =
    !isDmRoot &&
    segments.length > 0 &&
    (isAccepted || (!hasClass && (isTop || isLeaf)));

  if (collect) {
    const last = forcedSeg ?? segments[segments.length - 1]!;
    const itemName = name ?? stripSuffix(last);
    if (!itemName) ctx.errors.push("skipped entry with empty name");
    else ctx.items.push({ name: itemName, className: hasClass ? className : "Unknown", segments: [...segments], raw: entry, index: ctx.counter++ });
  } else if (!isDmRoot && !hasClass && !isTop && !isLeaf && segments.length === 0) {
    // Anonymous container with no name/path: children keep ancestry.
  } else if (!isDmRoot && !isAccepted && hasClass && isTop && isLeaf && segments.length > 0 && entry["_forceInclude"] !== true) {
    // A known other-class top-level leaf (e.g. Folder in a remote list) is
    // not an inventory item; ignore silently only for tree containers.
    // Flat lists of other-class entries are likewise not remotes/scripts.
  }

  if (childrenArr && childrenArr.length > 0) {
    // Duplicate-name disambiguation for ancestry-built segments.
    const counts = new Map<string, number>();
    const childNames: (string | undefined)[] = childrenArr.map((c) => {
      if (typeof c === "string") { const s = parsePath(c); return s.length ? stripSuffix(s[s.length - 1]!) : undefined; }
      if (isObj(c)) {
        const n = nameOf(c);
        if (n) return n;
        const p = rawPathOf(c);
        if (p) { const s = parsePath(p); return s.length ? stripSuffix(s[s.length - 1]!) : undefined; }
      }
      return undefined;
    });
    for (const n of childNames) if (n) counts.set(n, (counts.get(n) ?? 0) + 1);
    const seen = new Map<string, number>();
    ancestors.add(entry);
    childrenArr.forEach((child, i) => {
      const n = childNames[i];
      let forced: string | undefined;
      if (n && (counts.get(n) ?? 0) > 1) {
        const k = (seen.get(n) ?? 0) + 1; seen.set(n, k);
        forced = `${n}[${k}]`;
      }
      visit(child, segments, false, forced, ancestors, ctx, accepted);
    });
    ancestors.delete(entry);
  }
}

function flatten(input: unknown[], accepted: Set<string>, ctx: Ctx): void {
  for (const e of input) visit(e, [], true, undefined, new Set(), ctx, accepted);
}

// --- source mapping (scripts) ----------------------------------------------
function sourceInfo(raw: Record<string, unknown> | null): { available: boolean; size?: number } {
  if (!raw) return { available: false };
  let size: number | undefined;
  for (const k of ["sourceSize", "decompiledSize", "size", "chars", "charCount", "sourceLength", "decompiledLength", "length"]) {
    const v = raw[k];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) { size = Math.floor(v); break; }
  }
  const srcStr = typeof raw["source"] === "string" ? (raw["source"] as string)
    : typeof raw["decompiled"] === "string" ? (raw["decompiled"] as string)
    : typeof raw["text"] === "string" ? (raw["text"] as string) : undefined;
  if (size === undefined && srcStr !== undefined) size = srcStr.length;
  let available: boolean;
  const hs = raw["hasSource"] ?? raw["sourceAvailable"] ?? raw["hasDecompiled"] ?? raw["decompileAvailable"] ?? raw["outlineAvailable"];
  if (typeof hs === "boolean") available = hs;
  else if (srcStr !== undefined) available = srcStr.length > 0;
  else if (typeof raw["source"] === "boolean") available = raw["source"] as boolean;
  else if (size !== undefined) available = size > 0;
  else available = false;
  if (!available) return { available: false };
  return size !== undefined ? { available: true, size } : { available: true };
}

// --- builders ---------------------------------------------------------------
export function buildRemoteInventory(remotes: unknown[]): RemoteInventory {
  const ctx: Ctx = { errors: [], truncated: false, items: [], counter: 0 };
  try {
    const input = unwrapInput(remotes as unknown, ["remotes", "items", "children"], ctx);
    flatten(input, new Set(REMOTE_CLASSES), ctx);
  } catch (e) {
    ctx.errors.push(e instanceof Error ? e.message : String(e));
  }
  const byKey = new Map<string, { service: string; folderPath: string; className: string; items: (RemoteItem & { index: number })[] }>();
  const byClass: Record<string, number> = {};
  for (const it of ctx.items) {
    const segs = it.segments;
    const service = segs.length >= 2 ? segs[0]! : "";
    const folderSegs = segs.length >= 2 ? segs.slice(1, -1) : [];
    const folderPath = folderString(folderSegs);
    const key = `${service}|${folderPath}|${it.className}`;
    let g = byKey.get(key);
    if (!g) { g = { service, folderPath, className: it.className, items: [] }; byKey.set(key, g); }
    g.items.push({ name: it.name, path: toVpath(segs), className: it.className, index: it.index });
    byClass[it.className] = (byClass[it.className] ?? 0) + 1;
  }
  const classRank = (c: string): number => { const i = REMOTE_CLASSES.indexOf(c); return i >= 0 ? i : REMOTE_CLASSES.length; };
  const serviceRank = (s: string): number => { const i = SERVICE_ORDER.indexOf(s); return i >= 0 ? i : SERVICE_ORDER.length; };
  const groups: RemoteGroup[] = [...byKey.values()]
    .sort((a, b) => {
      const rs = serviceRank(a.service) - serviceRank(b.service); if (rs !== 0) return rs;
      const sc = cmpLower(a.service, b.service); if (sc !== 0) return sc;
      if (a.folderPath === "" && b.folderPath !== "") return -1;
      if (a.folderPath !== "" && b.folderPath === "") return 1;
      const fc = cmpLower(a.folderPath, b.folderPath); if (fc !== 0) return fc;
      const cr = classRank(a.className) - classRank(b.className); if (cr !== 0) return cr;
      return cmpLower(a.className, b.className);
    })
    .map((g) => ({
      key: `${g.service}|${g.folderPath}|${g.className}`,
      service: g.service, folderPath: g.folderPath, className: g.className, count: g.items.length,
      remotes: g.items
        .sort((x, y) => cmpLower(x.name, y.name) || cmp(x.path, y.path) || x.index - y.index)
        .map(({ name, path, className }) => ({ name, path, className })),
    }));
  const sortedByClass: Record<string, number> = {};
  for (const c of [...REMOTE_CLASSES.filter((c) => byClass[c]), ...Object.keys(byClass).filter((c) => !REMOTE_CLASSES.includes(c)).sort(cmpLower)]) {
    sortedByClass[c] = byClass[c]!;
  }
  return { groups, total: ctx.items.length, byClass: sortedByClass, truncated: ctx.truncated, errors: ctx.errors };
}

export function buildScriptInventory(scripts: unknown[]): ScriptInventory {
  const ctx: Ctx = { errors: [], truncated: false, items: [], counter: 0 };
  try {
    const input = unwrapInput(scripts as unknown, ["scripts", "files", "items", "children"], ctx);
    flatten(input, new Set(SCRIPT_CLASSES), ctx);
  } catch (e) {
    ctx.errors.push(e instanceof Error ? e.message : String(e));
  }
  const files: ScriptFile[] = ctx.items.map((it) => {
    const vpath = toVpath(it.segments);
    const parentPath = it.segments.length >= 2 ? toVpath(it.segments.slice(0, -1)) : "game://";
    const si = sourceInfo(it.raw);
    const f: ScriptFile = { vpath, name: it.name, className: it.className === "Unknown" ? "" : it.className, parentPath, sourceAvailable: si.available };
    if (si.size !== undefined) f.sourceSize = si.size;
    return f;
  });
  files.sort((a, b) => cmpLower(a.vpath, b.vpath) || cmp(a.vpath, b.vpath) || cmpLower(a.className, b.className) || cmpLower(a.name, b.name));
  const byParent: Record<string, number> = {};
  for (const f of files) byParent[f.parentPath] = (byParent[f.parentPath] ?? 0) + 1;
  const sortedByParent: Record<string, number> = {};
  for (const k of Object.keys(byParent).sort(cmpLower)) sortedByParent[k] = byParent[k]!;
  return { files, byParent: sortedByParent, total: files.length, truncated: ctx.truncated, errors: ctx.errors };
}

// --- rendering --------------------------------------------------------------
function budgetOf(opts: InventoryRenderOptions, def: number): number {
  const v = opts.maxChars;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return def;
  return Math.min(HARD_MAX_CHARS, Math.floor(v));
}

function fitLines(header: string[], body: string[], footer: string, maxChars: number, _truncatedIn: boolean): string {
  const full = [...header, ...body, footer].join("\n");
  if (full.length <= maxChars) return full;
  // Drop body lines (from the end) until header + marker + footer fits.
  let kept = body.length;
  const markerFor = (n: number): string => `… (truncated: +${n} more)`;
  while (kept > 0) {
    const dropped = body.length - kept;
    const cand = [...header, ...body.slice(0, kept), markerFor(dropped), footer.replace("truncated=false", "truncated=true")].join("\n");
    if (cand.length <= maxChars) return cand;
    kept--;
  }
  const cand = [header[0] ?? "", markerFor(body.length), footer.replace("truncated=false", "truncated=true")].join("\n");
  if (cand.length <= maxChars) return cand;
  // Extremely small budget: hard-cap, keeping the truncation marker visible.
  const marker = "… (truncated)";
  const head = header[0] ?? "";
  const avail = Math.max(0, maxChars - marker.length);
  const prefix = (head + "\n").slice(0, avail);
  return (prefix + marker).slice(0, maxChars);
}

export function renderRemoteInventory(inv: RemoteInventory, opts: InventoryRenderOptions = {}): string {
  try {
    const format = opts.format === "markdown" ? "markdown" : "text";
    const maxChars = budgetOf(opts ?? {}, DEFAULT_REMOTE_CHARS);
    const safe: RemoteInventory = isObj(inv) && Array.isArray((inv as RemoteInventory).groups) ? (inv as RemoteInventory) : { groups: [], total: 0, byClass: {}, truncated: false, errors: [] };
    const total = typeof safe.total === "number" ? safe.total : safe.groups.reduce((s, g) => s + (g.remotes?.length ?? 0), 0);
    const byClass = isObj(safe.byClass) ? safe.byClass : {};
    const classSummary = [...REMOTE_CLASSES, ...Object.keys(byClass).filter((c) => !REMOTE_CLASSES.includes(c)).sort(cmpLower)]
      .filter((c) => typeof byClass[c] === "number" && byClass[c]! > 0)
      .map((c) => `${c} ${byClass[c]}`).join(", ");
    const header = [format === "markdown"
      ? `## Remotes (${total}${classSummary ? `; ${classSummary}` : ""})`
      : `Remotes (${total} total${classSummary ? `; ${classSummary}` : ""})`];
    const body: string[] = [];
    if (safe.groups.length === 0) body.push(format === "markdown" ? "_(no remotes)_" : "(no remotes)");
    for (const g of safe.groups) {
      const key = g.key ?? `${g.service}|${g.folderPath}|${g.className}`;
      const count = g.count ?? g.remotes?.length ?? 0;
      body.push(format === "markdown" ? `### \`${key}\` ×${count}` : `${key} (${count}):`);
      for (const r of g.remotes ?? []) {
        body.push(format === "markdown"
          ? `- \`${r.className}\` ${JSON.stringify(r.name)} — ${r.path}`
          : `  - ${r.className} ${JSON.stringify(r.name)} — ${r.path}`);
      }
    }
    const footer = format === "markdown"
      ? `_remotes ${total} · truncated=${safe.truncated ? "true" : "false"}_`
      : `# remotes ${total} · truncated=${safe.truncated ? "true" : "false"}`;
    return fitLines(header, body, footer, maxChars, safe.truncated);
  } catch {
    return "Remotes (0 total)\n(no remotes)\n# remotes 0 · truncated=false";
  }
}

export function renderScriptInventory(inv: ScriptInventory, opts: InventoryRenderOptions = {}): string {
  try {
    const format = opts.format === "markdown" ? "markdown" : "text";
    const maxChars = budgetOf(opts ?? {}, DEFAULT_SCRIPT_CHARS);
    const safe: ScriptInventory = isObj(inv) && Array.isArray((inv as ScriptInventory).files) ? (inv as ScriptInventory) : { files: [], byParent: {}, total: 0, truncated: false, errors: [] };
    const total = typeof safe.total === "number" ? safe.total : safe.files.length;
    const availCount = safe.files.filter((f) => f.sourceAvailable).length;
    const header = [format === "markdown"
      ? `## Scripts (${total}${total ? `; source available ${availCount}` : ""})`
      : `Scripts (${total} total${total ? `; source available ${availCount}` : ""})`];
    const body: string[] = [];
    if (safe.files.length === 0) body.push(format === "markdown" ? "_(no scripts)_" : "(no scripts)");
    // Virtual-FS listing grouped by parentPath (sorted).
    const byParent = new Map<string, ScriptFile[]>();
    for (const f of safe.files) {
      const arr = byParent.get(f.parentPath) ?? []; arr.push(f); byParent.set(f.parentPath, arr);
    }
    for (const parent of [...byParent.keys()].sort(cmpLower)) {
      const files = byParent.get(parent)!;
      body.push(format === "markdown" ? `- \`${parent}\` ×${files.length}` : `${parent} (${files.length}):`);
      for (const f of files) {
        const src = f.sourceAvailable ? (f.sourceSize !== undefined ? `sourceAvailable, ${f.sourceSize}` : "sourceAvailable") : "no source";
        body.push(format === "markdown"
          ? `  - \`${f.className || "Unknown"}\` ${JSON.stringify(f.name)} — ${f.vpath} (${src})`
          : `  - ${f.className || "Unknown"} ${JSON.stringify(f.name)} — ${f.vpath} (${src})`);
      }
    }
    const footer = format === "markdown"
      ? `_scripts ${total} · truncated=${safe.truncated ? "true" : "false"}_`
      : `# scripts ${total} · truncated=${safe.truncated ? "true" : "false"}`;
    return fitLines(header, body, footer, maxChars, safe.truncated);
  } catch {
    return "Scripts (0 total)\n(no scripts)\n# scripts 0 · truncated=false";
  }
}
