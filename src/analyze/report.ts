// Deterministic GameProfile -> Markdown report generator.
// Pinned by research/present-formats.json `report{}`: 9 sections in order,
// per-section budgets (sum 22100 chars / 268 lines), global 24000 / 300,
// TOC with anchors, explicit truncation markers, no timestamps generated
// in the body (only profile-supplied meta values are echoed).
import type { GameProfile } from "./profile.js";

export type GameProfileLike = GameProfile | Record<string, unknown> | null | undefined;

export interface ReportOptions {
  treeText?: string;
  remotes?: unknown;
  scripts?: Array<{ path?: string; name?: string; analysis?: unknown }>;
  maxChars?: number;
  maxLines?: number;
}

export interface ReportSectionResult {
  name: string;
  chars: number;
  truncated: boolean;
}

export interface ReportResult {
  markdown: string;
  truncated: boolean;
  sections: ReportSectionResult[];
  errors: string[];
}

interface SectionDef {
  id: string;
  title: string;
  maxChars: number;
  maxLines: number;
}

export const REPORT_SECTIONS: SectionDef[] = [
  { id: "header", title: "Header", maxChars: 800, maxLines: 8 },
  { id: "summary", title: "Summary", maxChars: 1500, maxLines: 15 },
  { id: "remotes", title: "Remotes", maxChars: 5000, maxLines: 60 },
  { id: "scripts", title: "Scripts", maxChars: 3500, maxLines: 40 },
  { id: "services", title: "Services & top-level tree", maxChars: 3000, maxLines: 40 },
  { id: "outline-highlights", title: "Outline highlights", maxChars: 5000, maxLines: 60 },
  { id: "urls", title: "URLs & endpoints", maxChars: 1000, maxLines: 15 },
  { id: "gui", title: "GUI surfaces", maxChars: 1500, maxLines: 20 },
  { id: "truncations", title: "Truncations & notes", maxChars: 800, maxLines: 10 },
];

const GLOBAL_DEFAULT_CHARS = 24000;
const GLOBAL_DEFAULT_LINES = 300;
const HARD_MAX_CHARS = 48000;
const HARD_MAX_LINES = 600;
const NO_DATA = "no data";
const REMOTE_CLASSES = ["RemoteEvent", "UnreliableRemoteEvent", "RemoteFunction", "BindableEvent", "BindableFunction"];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
function dedupeSorted(values: string[]): string[] {
  return Array.from(new Set(values)).sort(cmpStr);
}
function slugify(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9\s-]/g, "").trim().replace(/\s/g, "-");
}
function cleanValue(v: unknown): string {
  if (typeof v === "string") return v.replace(/[\r\n]+/g, " ").trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v === "boolean") return String(v);
  return "";
}
function cell(v: string): string {
  return v.replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
}
function splitLines(text: string): string[] {
  return text.replace(/\r\n?/g, "\n").split("\n");
}
function strArray(value: unknown, field: string, errors: string[]): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    errors.push(`${field}: expected array, got ${value === null ? "null" : typeof value}`);
    return [];
  }
  const out: string[] = [];
  let bad = 0;
  for (const item of value) {
    if (typeof item === "string") {
      if (item.length > 0) out.push(item);
    } else if (typeof item === "number" && Number.isFinite(item)) {
      out.push(String(item));
    } else if (isRecord(item)) {
      let picked = "";
      for (const k of ["path", "name", "value", "target", "title", "id"]) {
        const s = cleanValue(item[k]);
        if (s) { picked = s; break; }
      }
      if (picked) out.push(picked); else bad++;
    } else {
      bad++;
    }
  }
  if (bad > 0) errors.push(`${field}: ${bad} malformed item(s) ignored`);
  return out;
}
function numArray(value: unknown, field: string, errors: string[]): number[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    errors.push(`${field}: expected array, got ${value === null ? "null" : typeof value}`);
    return [];
  }
  const out: number[] = [];
  for (const item of value) {
    if (typeof item === "number" && Number.isFinite(item)) out.push(item);
    else if (isRecord(item) && typeof item["value"] === "number" && Number.isFinite(item["value"] as number)) out.push(item["value"] as number);
    else if (typeof item === "string" && item.trim() !== "" && Number.isFinite(Number(item))) out.push(Number(item));
  }
  return out;
}
function clampBudget(v: unknown, fallback: number, hardMax: number, errors: string[], name: string): number {
  if (v === undefined) return fallback;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
    errors.push(`${name}: invalid budget ${String(v)}, using default`);
    return fallback;
  }
  // Explicit budgets are honoured (even small ones for testing); only the
  // pinned hard cap is enforced above.
  return Math.min(Math.floor(v), hardMax);
}

interface RemoteItem {
  name: string;
  path: string;
  className: string;
  service: string;
  folder: string;
  listeners: string;
}
interface ScriptItem {
  path: string;
  name: string;
  className: string;
  chars: number | null;
  lines: number | null;
  analysis: unknown;
}

function lastSegment(path: string): string {
  const parts = path.split("/").filter((p) => p.length > 0);
  let last = parts.length > 0 ? (parts[parts.length - 1] as string) : path;
  try { last = decodeURIComponent(last); } catch { /* keep raw */ }
  return last.replace(/\[\d+\]$/, "");
}
function serviceOf(path: string): string {
  const p = path.replace(/^game:\/\//, "").replace(/^game\./, "");
  const first = p.split(/[./]/)[0];
  return first ?? "";
}
function folderOf(path: string): string {
  const p = path.replace(/^game:\/\//, "").replace(/^game\./, "");
  const segs = p.split(/[./]/).filter((s) => s.length > 0);
  return segs.length > 2 ? segs.slice(1, -1).join("/") : "";
}
function guessRemoteClass(s: string): string {
  for (const c of REMOTE_CLASSES) if (s.includes(c)) return c;
  return "";
}
function listenersText(rec: Record<string, unknown>): string {
  const l = rec["listeners"];
  if (isRecord(l)) {
    const parts: string[] = [];
    if (typeof l["incoming"] === "number") parts.push(`incoming ${l["incoming"]}`);
    if (typeof l["outgoing"] === "number") parts.push(`outgoing ${l["outgoing"]}`);
    return parts.join(", ");
  }
  return cleanValue(rec["listeners"]);
}
function normalizeRemotes(raw: unknown, fallback: string[], errors: string[]): RemoteItem[] {
  const items: RemoteItem[] = [];
  const pushRec = (rec: Record<string, unknown>): void => {
    const path = cleanValue(rec["path"]) || cleanValue(rec["gamePath"]);
    const name = cleanValue(rec["name"]) || (path ? lastSegment(path) : "");
    if (!path && !name) return;
    const className = cleanValue(rec["className"]) || cleanValue(rec["class"]) || (path ? guessRemoteClass(path) : "") || guessRemoteClass(name);
    items.push({
      name: name || path,
      path: path || name,
      className,
      service: cleanValue(rec["service"]) || (path ? serviceOf(path) : ""),
      folder: cleanValue(rec["folder"]) || (path ? folderOf(path) : ""),
      listeners: listenersText(rec),
    });
  };
  if (raw !== undefined && raw !== null) {
    if (Array.isArray(raw)) {
      for (const r of raw) {
        if (typeof r === "string") {
          if (r) items.push({ name: lastSegment(r), path: r, className: guessRemoteClass(r), service: serviceOf(r), folder: folderOf(r), listeners: "" });
        } else if (isRecord(r)) pushRec(r);
      }
    } else if (isRecord(raw)) {
      // {groups:[{items:[...]}]} | {items:[...]} | {total, groups...}
      let handled = false;
      const groups = raw["groups"];
      if (Array.isArray(groups)) {
        handled = true;
        for (const g of groups) {
          if (!isRecord(g)) continue;
          const gi = g["items"];
          if (Array.isArray(gi)) for (const r of gi) { if (isRecord(r)) pushRec(r); else if (typeof r === "string" && r) items.push({ name: lastSegment(r), path: r, className: guessRemoteClass(r), service: serviceOf(r), folder: folderOf(r), listeners: "" }); }
        }
      }
      const direct = raw["items"];
      if (Array.isArray(direct)) {
        handled = true;
        for (const r of direct) {
          if (isRecord(r)) pushRec(r);
          else if (typeof r === "string" && r) items.push({ name: lastSegment(r), path: r, className: guessRemoteClass(r), service: serviceOf(r), folder: folderOf(r), listeners: "" });
        }
      }
      if (!handled) {
        // Record keyed by anything: take string values.
        for (const v of Object.values(raw)) {
          if (typeof v === "string" && v) items.push({ name: lastSegment(v), path: v, className: guessRemoteClass(v), service: serviceOf(v), folder: folderOf(v), listeners: "" });
          else if (isRecord(v)) pushRec(v);
        }
        if (items.length === 0) errors.push("remotes: unrecognized shape, ignored");
      }
    } else {
      errors.push("remotes: expected array or object, ignored");
    }
  }
  if (items.length === 0) {
    for (const p of fallback) {
      items.push({ name: lastSegment(p), path: p, className: guessRemoteClass(p), service: serviceOf(p), folder: folderOf(p), listeners: "" });
    }
  }
  // Deterministic: service (canonical-ish alpha), folder ("" first), class order, name, path.
  const classRank = (c: string): number => {
    const i = REMOTE_CLASSES.indexOf(c);
    return i < 0 ? REMOTE_CLASSES.length : i;
  };
  items.sort((a, b) =>
    cmpStr(a.service.toLowerCase(), b.service.toLowerCase()) ||
    cmpStr(a.folder.toLowerCase(), b.folder.toLowerCase()) ||
    classRank(a.className) - classRank(b.className) ||
    cmpStr(a.name.toLowerCase(), b.name.toLowerCase()) ||
    cmpStr(a.path, b.path) ||
    cmpStr(a.name, b.name),
  );
  // Dedupe by path+name+class.
  const seen = new Set<string>();
  return items.filter((it) => {
    const k = `${it.path}\0${it.name}\0${it.className}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function normalizeScripts(
  raw: ReportOptions["scripts"],
  fallback: string[],
  errors: string[],
): ScriptItem[] {
  const items: ScriptItem[] = [];
  if (Array.isArray(raw)) {
    for (const s of raw) {
      if (!isRecord(s)) { errors.push("scripts: malformed entry ignored"); continue; }
      const path = cleanValue(s["path"]) || cleanValue(s["name"]) || cleanValue((s as unknown as Record<string, unknown>)["gamePath"]);
      if (!path) continue;
      const rec = s as unknown as Record<string, unknown>;
      const analysis = rec["analysis"];
      let chars: number | null = null;
      let lines: number | null = null;
      if (typeof rec["chars"] === "number" && Number.isFinite(rec["chars"])) chars = rec["chars"];
      if (typeof rec["lines"] === "number" && Number.isFinite(rec["lines"])) lines = rec["lines"];
      if (isRecord(analysis) && isRecord(analysis["stats"])) {
        const st = analysis["stats"] as Record<string, unknown>;
        if (chars === null && typeof st["chars"] === "number") chars = st["chars"] as number;
        if (lines === null && typeof st["lines"] === "number") lines = st["lines"] as number;
      }
      items.push({
        path,
        name: cleanValue(s.name) || lastSegment(path),
        className: cleanValue(rec["className"]) || cleanValue(rec["class"]) || "",
        chars,
        lines,
        analysis,
      });
    }
  }
  if (items.length === 0) {
    for (const p of fallback) items.push({ path: p, name: lastSegment(p), className: "", chars: null, lines: null, analysis: undefined });
  }
  items.sort((a, b) => cmpStr(a.path, b.path) || cmpStr(a.name, b.name));
  const seen = new Set<string>();
  return items.filter((it) => {
    if (seen.has(it.path)) return false;
    seen.add(it.path);
    return true;
  });
}

function outlineScore(analysis: unknown): number {
  if (!isRecord(analysis)) return 0;
  const len = (v: unknown): number => (Array.isArray(v) ? v.length : 0);
  let score = len(analysis["remoteCalls"]) * 3 + len(analysis["remoteNames"]) * 3;
  score += len(analysis["signals"]);
  if (isRecord(analysis["exports"]) && isRecord(analysis["exports"]["returnedTable"])) {
    score += len((analysis["exports"]["returnedTable"] as Record<string, unknown>)["members"]);
  }
  if (Array.isArray(analysis["topLevel"])) {
    score += (analysis["topLevel"] as unknown[]).filter((t) => isRecord(t) && (t["kind"] === "function" || t["kind"] === "method")).length;
  }
  return score;
}

function compactOutline(analysis: unknown): string[] {
  if (!isRecord(analysis)) return [];
  const out: string[] = [];
  const namesOf = (v: unknown, keys: string[]): string[] => {
    if (!Array.isArray(v)) return [];
    const out2: string[] = [];
    for (const item of v) {
      if (typeof item === "string") out2.push(item);
      else if (isRecord(item)) {
        for (const k of keys) {
          const s = cleanValue(item[k]);
          if (s) { out2.push(s); break; }
        }
      }
    }
    return out2;
  };
  if (isRecord(analysis["exports"]) && isRecord(analysis["exports"]["returnedTable"])) {
    const members = namesOf((analysis["exports"]["returnedTable"] as Record<string, unknown>)["members"], ["name"]);
    if (members.length) out.push(`exports: ${members.slice(0, 12).join(", ")}${members.length > 12 ? ` (+${members.length - 12} more)` : ""}`);
  }
  const rc = namesOf(analysis["remoteCalls"], ["receiver", "method", "literalArg"]);
  if (Array.isArray(analysis["remoteCalls"]) && analysis["remoteCalls"].length) {
    const desc = (analysis["remoteCalls"] as unknown[]).slice(0, 6).map((r) => {
      if (!isRecord(r)) return cleanValue(r);
      const recv = cleanValue(r["receiver"]);
      const meth = cleanValue(r["method"]);
      const arg = cleanValue(r["literalArg"]);
      return [recv, meth ? `${meth}(${arg ? JSON.stringify(arg) : ""})` : ""].filter(Boolean).join(":");
    }).filter(Boolean);
    if (desc.length) out.push(`remoteCalls: ${desc.join("; ")}`);
    else if (rc.length) out.push(`remoteCalls: ${rc.slice(0, 6).join(", ")}`);
  } else if (rc.length) out.push(`remoteCalls: ${rc.slice(0, 6).join(", ")}`);
  const sig = namesOf(analysis["signals"], ["receiver"]);
  if (sig.length) out.push(`signals: ${sig.slice(0, 6).join(", ")}`);
  const svc = namesOf(analysis["services"], ["name"]);
  if (svc.length) out.push(`services: ${svc.slice(0, 8).join(", ")}`);
  const req = namesOf(analysis["requires"], ["target"]);
  if (req.length) out.push(`requires: ${req.slice(0, 8).join(", ")}`);
  if (Array.isArray(analysis["renames"]) && analysis["renames"].length) {
    const parts: string[] = [];
    for (const r of (analysis["renames"] as unknown[]).slice(0, 6)) {
      if (!isRecord(r)) continue;
      const o = cleanValue(r["original"]);
      const s = cleanValue(r["suggested"]);
      if (o && s) parts.push(`${s} (orig: ${o})`);
      else if (s) parts.push(s);
      else if (o) parts.push(o);
    }
    if (parts.length) out.push(`renames: ${parts.join(", ")}`);
  }
  return out;
}

export function renderReport(profile: GameProfileLike, opts?: ReportOptions): ReportResult {
  const errors: string[] = [];
  try {
    return renderReportInner(profile, opts ?? {}, errors);
  } catch (e) {
    errors.push(`renderReport failed: ${e instanceof Error ? e.message : String(e)}`);
    // Never throw: fall back to a minimal skeleton with the pinned headings.
    try {
      return renderReportInner(null, {}, errors);
    } catch {
      const sections = REPORT_SECTIONS.map((s, i) => ({ name: `${i + 1}. ${s.title}`, chars: 0, truncated: true }));
      return { markdown: "# Game profile report\n\nno data\n", truncated: true, sections, errors };
    }
  }
}

function renderReportInner(profileIn: GameProfileLike, opts: ReportOptions, errors: string[]): ReportResult {
  const profile: Record<string, unknown> = isRecord(profileIn) ? profileIn : {};
  if (profileIn !== null && profileIn !== undefined && !isRecord(profileIn)) {
    errors.push("profile: expected object");
  }
  const meta: Record<string, unknown> = isRecord(profile["meta"]) ? (profile["meta"] as Record<string, unknown>) : {};
  if (profile["meta"] !== undefined && !isRecord(profile["meta"])) errors.push("meta: expected object");
  const inventories: Record<string, unknown> = isRecord(profile["inventories"]) ? (profile["inventories"] as Record<string, unknown>) : {};
  if (profile["inventories"] !== undefined && !isRecord(profile["inventories"])) errors.push("inventories: expected object");
  const constants: Record<string, unknown> = isRecord(inventories["constants"]) ? (inventories["constants"] as Record<string, unknown>) : {};

  const placeId = cleanValue(profile["placeId"]) || cleanValue(meta["placeId"]);
  const placeName = cleanValue(meta["placeName"]) || cleanValue(profile["placeName"]);
  const universeId = cleanValue(meta["universeId"]) || cleanValue(profile["universeId"]);
  const jobId = cleanValue(meta["jobId"]) || cleanValue(profile["jobId"]);
  const capturedAt = cleanValue(meta["capturedAt"]) || cleanValue(profile["capturedAt"]) || cleanValue(profile["updatedAt"]);
  const executor = cleanValue(meta["executor"]) || cleanValue(profile["executor"]);
  const executorVersion = cleanValue(meta["executorVersion"]) || cleanValue(profile["executorVersion"]);
  const pid = cleanValue(meta["pid"]) || cleanValue(profile["clientPid"]) || cleanValue(meta["clientPid"]);

  const scriptsInv = dedupeSorted(strArray(inventories["scripts"], "inventories.scripts", errors));
  const remotesInv = dedupeSorted(strArray(inventories["remotes"], "inventories.remotes", errors));
  const urlsInvRaw = dedupeSorted(strArray(inventories["urls"], "inventories.urls", errors));
  const urlsInv = urlsInvRaw.filter((u) => /^https?:\/\//i.test(u));
  const servicesInv = dedupeSorted(strArray(inventories["services"], "inventories.services", errors));
  const tagsInv = dedupeSorted(strArray(inventories["tags"], "inventories.tags", errors));
  const guiInv = dedupeSorted(strArray(inventories["gui"], "inventories.gui", errors));
  const modulesInv = dedupeSorted(strArray(inventories["modules"], "inventories.modules", errors));
  const constStrings = dedupeSorted(strArray(constants["strings"], "inventories.constants.strings", errors));
  const constNumbers = numArray(constants["numbers"], "inventories.constants.numbers", errors).sort((a, b) => a - b);

  let truncatedKinds: string[] = [];
  if (Array.isArray(profile["truncatedKinds"])) {
    truncatedKinds = dedupeSorted(strArray(profile["truncatedKinds"], "truncatedKinds", errors));
  } else if (profile["truncatedKinds"] !== undefined) {
    errors.push("truncatedKinds: expected array");
  }
  const profileTruncated = profile["truncated"] === true;

  const remotes = normalizeRemotes(opts.remotes, remotesInv, errors);
  const scripts = normalizeScripts(opts.scripts, scriptsInv, errors);

  const treeText = typeof opts.treeText === "string" ? opts.treeText.replace(/\r\n?/g, "\n") : "";
  if (opts.treeText !== undefined && typeof opts.treeText !== "string") errors.push("treeText: expected string");

  const maxChars = clampBudget(opts.maxChars, GLOBAL_DEFAULT_CHARS, HARD_MAX_CHARS, errors, "maxChars");
  const maxLines = clampBudget(opts.maxLines, GLOBAL_DEFAULT_LINES, HARD_MAX_LINES, errors, "maxLines");

  // ---- Section bodies (full, before fitting) ----
  const headerLines: string[] = [];
  headerLines.push(`- place: ${placeId || NO_DATA}${placeName ? ` (${placeName})` : ""}`);
  const metaParts: string[] = [];
  if (universeId) metaParts.push(`universe ${universeId}`);
  if (jobId) metaParts.push(`job ${jobId}`);
  if (capturedAt) metaParts.push(`captured ${capturedAt}`);
  headerLines.push(`- ${metaParts.length ? metaParts.join(" · ") : `identity: ${NO_DATA}`}`);
  const execParts: string[] = [];
  if (executor) execParts.push(executor);
  if (executorVersion) execParts.push(`v${executorVersion.replace(/^v/, "")}`);
  if (pid) execParts.push(`pid ${pid}`);
  if (execParts.length) headerLines.push(`- executor: ${execParts.join(" ")}`);
  if (!placeId && !placeName) headerLines.push(`- ${NO_DATA}: no profile identity supplied`);
  headerLines.push(`- schema: ${cleanValue(profile["schemaVersion"]) || "1"}`);

  const remoteByClass = new Map<string, number>();
  for (const r of remotes) {
    const k = r.className || "unknown";
    remoteByClass.set(k, (remoteByClass.get(k) ?? 0) + 1);
  }
  const classCounts = REMOTE_CLASSES.filter((c) => remoteByClass.has(c)).map((c) => `${c} ${remoteByClass.get(c)}`);
  const unknownRemoteCount = remoteByClass.get("unknown") ?? 0;
  if (unknownRemoteCount) classCounts.push(`unknown ${unknownRemoteCount}`);
  // Other classes not in pinned list, deterministic order.
  for (const k of Array.from(remoteByClass.keys()).sort(cmpStr)) {
    if (!REMOTE_CLASSES.includes(k) && k !== "unknown") classCounts.push(`${k} ${remoteByClass.get(k)}`);
  }
  const summaryLines: string[] = [];
  summaryLines.push(
    `- services: ${servicesInv.length} · scripts: ${scripts.length} · remotes: ${remotes.length}` +
      (classCounts.length ? ` (${classCounts.join(", ")})` : "") +
      ` · urls: ${urlsInv.length} · gui: ${guiInv.length} · modules: ${modulesInv.length} · tags: ${tagsInv.length}`,
  );
  summaryLines.push(`- constants: strings ${constStrings.length} · numbers ${constNumbers.length}`);
  if (truncatedKinds.length) summaryLines.push(`- truncatedKinds: ${truncatedKinds.join(", ")}`);
  // Formatter availability only if supplied in meta (deterministic, from profile).
  const stylua = meta["stylua"];
  if (typeof stylua === "boolean") {
    const ver = cleanValue(meta["styluaVersion"]);
    summaryLines.push(`- formatter (stylua): ${stylua}${ver ? ` ${ver}` : ""}`);
  } else if (isRecord(stylua)) {
    const avail = stylua["available"] === true;
    const ver = cleanValue(stylua["version"]);
    summaryLines.push(`- formatter (stylua): ${avail}${ver ? ` ${ver}` : ""}`);
  }
  if (scripts.length === 0 && remotes.length === 0 && servicesInv.length === 0) {
    summaryLines.push(`- ${NO_DATA}: profile has no inventories`);
  }

  const remoteLines: string[] = [];
  if (remotes.length === 0) {
    remoteLines.push(`- ${NO_DATA}: no remotes recorded`);
  } else {
    remoteLines.push(`| Remote | Class | Path | Listeners |`);
    remoteLines.push(`| --- | --- | --- | --- |`);
    for (const r of remotes) {
      remoteLines.push(`| ${cell(r.name)} | ${cell(r.className)} | ${cell(r.path)} | ${cell(r.listeners)} |`);
    }
  }

  const scriptLines: string[] = [];
  if (scripts.length === 0) {
    scriptLines.push(`- ${NO_DATA}: no scripts recorded`);
  } else {
    const byChars = [...scripts].sort((a, b) => {
      const ac = a.chars ?? -1;
      const bc = b.chars ?? -1;
      return bc - ac || cmpStr(a.path, b.path);
    });
    const top = byChars.slice(0, 20);
    scriptLines.push(`| Script | Class | Chars | Lines |`);
    scriptLines.push(`| --- | --- | --- | --- |`);
    for (const s of top) {
      scriptLines.push(`| ${cell(s.path)} | ${cell(s.className)} | ${s.chars === null ? "" : s.chars} | ${s.lines === null ? "" : s.lines} |`);
    }
    if (scripts.length > top.length) scriptLines.push(`- …truncated ${scripts.length - top.length} more (budget)`);
    // Counts by service are exact (not suffixed unless truncated by fitting).
    const byService = new Map<string, number>();
    for (const s of scripts) {
      const k = serviceOf(s.path) || "unknown";
      byService.set(k, (byService.get(k) ?? 0) + 1);
    }
    const svcParts = Array.from(byService.keys()).sort(cmpStr).map((k) => `${k}: ${byService.get(k)}`);
    if (svcParts.length) scriptLines.push(`- by service: ${svcParts.join(", ")}`);
  }

  const treeLines: string[] = [];
  if (treeText.trim().length > 0) {
    treeLines.push("```text");
    treeLines.push(...splitLines(treeText.replace(/\n$/, "")));
    treeLines.push("```");
  } else if (servicesInv.length > 0) {
    for (const s of servicesInv) treeLines.push(`- ${cell(s)}`);
  } else {
    treeLines.push(`- ${NO_DATA}: no tree rendering supplied and no services recorded`);
  }

  const scored = scripts
    .map((s) => ({ s, score: outlineScore(s.analysis) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || cmpStr(a.s.path, b.s.path))
    .slice(0, 8);
  const outlineLines: string[] = [];
  if (scored.length === 0) {
    outlineLines.push(`- ${NO_DATA}: no script analyses supplied`);
  } else {
    for (const { s, score } of scored) {
      outlineLines.push(`- ${cell(s.path)} (score ${score})`);
      for (const l of compactOutline(s.analysis)) outlineLines.push(`  - ${l}`);
    }
  }

  const urlLines: string[] = [];
  if (urlsInv.length === 0) {
    urlLines.push(`- ${NO_DATA}: no URLs recorded`);
  } else {
    for (const u of urlsInv.slice(0, 40)) urlLines.push(`- ${cell(u)}`);
    if (urlsInv.length > 40) urlLines.push(`- …truncated ${urlsInv.length - 40} more (budget)`);
  }

  const guiLines: string[] = [];
  if (guiInv.length === 0) {
    guiLines.push(`- ${NO_DATA}: no GUI surfaces recorded`);
  } else {
    for (const g of guiInv.slice(0, 25)) guiLines.push(`- ${cell(g)}`);
    if (guiInv.length > 25) guiLines.push(`- …truncated ${guiInv.length - 25} more (budget)`);
  }

  const bodies: string[][] = [headerLines, summaryLines, remoteLines, scriptLines, treeLines, outlineLines, urlLines, guiLines, []];

  // ---- Preamble (title + TOC) ----
  const headingOf = (i: number): string => `## ${i + 1}. ${(REPORT_SECTIONS[i] as SectionDef).title}`;
  const titleText = placeName || placeId || NO_DATA;
  const preambleLines: string[] = [`# Game profile report — ${titleText}`, "", "Contents"];
  REPORT_SECTIONS.forEach((s, i) => {
    preambleLines.push(`- [${i + 1}. ${s.title}](#${slugify(`${i + 1}. ${s.title}`)})`);
  });
  preambleLines.push("");

  // ---- Fitting ----
  const blocks: string[] = [];
  const sectionResults: ReportSectionResult[] = [];
  let usedChars = preambleLines.join("\n").length;
  let usedLines = preambleLines.length;
  let anyTruncated = profileTruncated;
  const truncatedSectionNames: string[] = [];

  const fitSection = (idx: number, rawBody: string[]): { block: string; truncated: boolean; omitted: boolean } => {
    const def = REPORT_SECTIONS[idx] as SectionDef;
    const heading = headingOf(idx);
    const remainingSections = REPORT_SECTIONS.length - idx - 1;
    // Reserve a heading + stub line (+separator) per remaining section.
    let reserveChars = 0;
    let reserveLines = 0;
    for (let j = idx + 1; j < REPORT_SECTIONS.length; j++) {
      reserveChars += headingOf(j).length + 1 + "(omitted: global budget reached)".length + 3;
      reserveLines += 3;
    }
    const sepChars = blocks.length > 0 ? 2 : 0;
    const sepLines = blocks.length > 0 ? 1 : 0;
    const availChars = maxChars - usedChars - sepChars - reserveChars;
    const availLines = maxLines - usedLines - sepLines - reserveLines;
    if (availChars < heading.length || availLines < 1) {
      // Cannot even fit the heading: emit heading-only stub if it fits raw
      // global budget ignoring reserves, else omit (budget wins).
      if (usedChars + sepChars + heading.length <= maxChars && usedLines + sepLines + 1 <= maxLines) {
        const block = heading;
        usedChars += sepChars + block.length;
        usedLines += sepLines + 1;
        blocks.push(block);
        return { block, truncated: true, omitted: true };
      }
      return { block: "", truncated: true, omitted: true };
    }
    // Section budget includes its heading line.
    const sectionCharBudget = Math.min(def.maxChars, availChars);
    const sectionLineBudget = Math.min(def.maxLines, availLines);
    const markerFor = (n: number): string => `- …truncated ${n} more (budget) (section truncated: +${n} more lines estimated)`;
    const bodyCharBudget = sectionCharBudget - heading.length - 1;
    const bodyLineBudget = Math.max(0, sectionLineBudget - 1);

    // Determine if raw body fits section+global budgets (without marker).
    let rawChars = 0;
    let fits = rawBody.length <= bodyLineBudget;
    if (fits) {
      for (const l of rawBody) rawChars += l.length + 1;
      if (rawChars - (rawBody.length ? 1 : 0) > bodyCharBudget) fits = false;
    }
    if (fits) {
      const block = [heading, ...rawBody].join("\n");
      usedChars += sepChars + block.length;
      usedLines += sepLines + block.split("\n").length;
      blocks.push(block);
      return { block, truncated: false, omitted: false };
    }
    // Truncated: reserve room for the marker line.
    const probeMarker = markerFor(999999);
    const markerChars = probeMarker.length + 1;
    const budgetForBodyChars = Math.max(0, bodyCharBudget - markerChars);
    const budgetForBodyLines = Math.max(0, bodyLineBudget - 1);
    const kept: string[] = [];
    let keptChars = 0;
    for (const l of rawBody) {
      if (kept.length >= budgetForBodyLines) break;
      const need = kept.length === 0 ? l.length : keptChars + 1 + l.length;
      if (need > budgetForBodyChars) break;
      kept.push(l);
      keptChars = need;
    }
    const omittedCount = Math.max(1, rawBody.length - kept.length);
    const marker = markerFor(omittedCount);
    const blockLines = [heading, ...kept, marker];
    let block = blockLines.join("\n");
    // Edge: marker itself may overflow a very small budget; drop kept lines.
    while (block.length > sectionCharBudget && kept.length > 0) {
      kept.pop();
      block = [heading, ...kept, markerFor(Math.max(1, rawBody.length - kept.length))].join("\n");
    }
    if (block.length > sectionCharBudget) {
      // Heading + marker still too big: heading only.
      block = heading;
    }
    const blockLineCount = block.split("\n").length;
    usedChars += sepChars + block.length;
    usedLines += sepLines + blockLineCount;
    blocks.push(block);
    return { block, truncated: true, omitted: false };
  };

  for (let i = 0; i < 8; i++) {
    const body = bodies[i] as string[];
    const res = fitSection(i, body);
    const def = REPORT_SECTIONS[i] as SectionDef;
    sectionResults.push({ name: `${i + 1}. ${def.title}`, chars: res.block.length, truncated: res.truncated });
    if (res.truncated) {
      anyTruncated = true;
      truncatedSectionNames.push(`${i + 1}. ${def.title}`);
    }
  }

  // Section 9 built after fitting 1-8 so it can honestly list cuts.
  const truncLines: string[] = [];
  if (truncatedKinds.length) truncLines.push(`- truncatedKinds: ${truncatedKinds.join(", ")}`);
  if (profileTruncated && truncatedKinds.length === 0) truncLines.push(`- profile truncated: true`);
  if (truncatedSectionNames.length) truncLines.push(`- sections truncated: ${truncatedSectionNames.join(", ")}`);
  for (const e of errors.slice(0, 4)) truncLines.push(`- ${cell(e)}`);
  if (truncLines.length === 0) truncLines.push(`- none: no truncations recorded`);
  if (!placeId && scripts.length === 0 && remotes.length === 0) {
    truncLines.push(`- profile has no GameProfile data for this place (${NO_DATA})`);
  }
  const res9 = fitSection(8, truncLines);
  sectionResults.push({ name: `9. ${(REPORT_SECTIONS[8] as SectionDef).title}`, chars: res9.block.length, truncated: res9.truncated });
  if (res9.truncated) anyTruncated = true;

  let markdown = [...preambleLines, ...blocks.filter((b) => b.length > 0)].join("\n");
  // Final safety net: enforce global budgets strictly if anything slipped.
  if (markdown.length > maxChars || markdown.split("\n").length > maxLines) {
    anyTruncated = true;
    const lines = markdown.split("\n");
    // Cut at last complete line within both budgets (keep at least TOC).
    let out: string[] = [];
    let chars = 0;
    for (const l of lines) {
      const need = out.length === 0 ? l.length : chars + 1 + l.length;
      if (need > maxChars || out.length + 1 > maxLines) break;
      out.push(l);
      chars = need;
    }
    if (out.length === 0 && maxChars > 0) out = [lines[0]?.slice(0, maxChars) ?? ""];
    markdown = out.join("\n");
    // Recompute section chars against emitted text is complex; keep reported
    // block lengths but flag truncated. Sections not present get truncated.
    for (const s of sectionResults) {
      if (!markdown.includes(`## ${s.name}`)) { s.truncated = true; s.chars = 0; }
    }
  }
  if (markdown.length > maxChars || markdown.split("\n").length > maxLines) {
    // Last resort character slice (only reachable with absurd budgets).
    markdown = markdown.split("\n").slice(0, Math.max(1, maxLines)).join("\n").slice(0, Math.max(0, maxChars));
    anyTruncated = true;
  }

  return { markdown, truncated: anyTruncated, sections: sectionResults, errors };
}
