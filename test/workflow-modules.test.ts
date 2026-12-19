// Unit tests for the sequenced workflow modules: scriptDiff, pagination,
// reportExport, fanout. Pure data fixtures, no live client/network.
// Run: npm run build && node --experimental-strip-types --test test/workflow-modules.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  diffScriptSnapshots,
  normalizeScriptSnapshot,
} from "../dist/workflow/scriptDiff.js";

import {
  PaginationError,
  decodeCursor,
  encodeCursor,
  paginate,
  tryDecodeCursor,
} from "../dist/workflow/pagination.js";

import {
  escapeMarkdownTableCell,
  renderMarkdownReport,
  renderMermaidGraph,
  sanitizeMermaidLabel,
} from "../dist/workflow/reportExport.js";

import { planFanout } from "../dist/workflow/fanout.js";

// ------------------------------------------------------------------ scriptDiff

test("scriptDiff: empty and identical snapshots", () => {
  const empty = diffScriptSnapshots([], []);
  assert.equal(empty.identical, true);
  assert.deepEqual(empty.added, []);
  assert.deepEqual(empty.removed, []);
  assert.deepEqual(empty.changed, []);
  assert.equal(empty.addedCount, 0);
  assert.equal(empty.removedCount, 0);
  assert.equal(empty.changedCount, 0);
  assert.equal(empty.unchangedCount, 0);
  assert.equal(empty.beforeCount, 0);
  assert.equal(empty.afterCount, 0);

  const snap = [
    { path: "game.ServerScriptService.B", hash: "h-b" },
    { path: "game.ServerScriptService.A", hash: "h-a" },
  ];
  const same = diffScriptSnapshots(snap, snap);
  assert.equal(same.identical, true);
  assert.equal(same.unchangedCount, 2);
  assert.equal(same.beforeCount, 2);
  assert.equal(same.afterCount, 2);
  assert.deepEqual(same.truncated, { added: false, removed: false, changed: false });
});

test("scriptDiff: added, removed, changed sorted by path", () => {
  const before = [
    { path: "z/removed.lua", hash: "r1" },
    { path: "b/changed.lua", hash: "old" },
    { path: "a/same.lua", hash: "same" },
  ];
  const after = [
    { path: "m/added.lua", hash: "n2" },
    { path: "b/changed.lua", hash: "new" },
    { path: "c/added.lua", hash: "n1" },
    { path: "a/same.lua", hash: "same" },
  ];
  const r = diffScriptSnapshots(before, after);
  assert.deepEqual(r.added, [
    { path: "c/added.lua", hash: "n1" },
    { path: "m/added.lua", hash: "n2" },
  ]);
  assert.deepEqual(r.removed, [{ path: "z/removed.lua", hash: "r1" }]);
  assert.deepEqual(r.changed, [{ path: "b/changed.lua", beforeHash: "old", afterHash: "new" }]);
  assert.equal(r.addedCount, 2);
  assert.equal(r.removedCount, 1);
  assert.equal(r.changedCount, 1);
  assert.equal(r.unchangedCount, 1);
  assert.equal(r.beforeCount, 3);
  assert.equal(r.afterCount, 4);
  assert.equal(r.identical, false);
});

test("scriptDiff: record and wrapper snapshot shapes are equivalent", () => {
  const asRecords = diffScriptSnapshots(
    { "a.lua": "1", "b.lua": "2" },
    { "b.lua": "9", "c.lua": "3" },
  );
  const asArrays = diffScriptSnapshots(
    [
      { path: "a.lua", hash: "1" },
      { path: "b.lua", hash: "2" },
    ],
    [
      { path: "b.lua", hash: "9" },
      { path: "c.lua", hash: "3" },
    ],
  );
  assert.deepEqual(asRecords, asArrays);
  const wrapped = diffScriptSnapshots(
    { scripts: { "a.lua": "1", "b.lua": "2" } },
    { scripts: [{ path: "b.lua", hash: "9" }, { path: "c.lua", hash: "3" }] },
  );
  assert.deepEqual(wrapped, asArrays);
  assert.deepEqual(wrapped.added, [{ path: "c.lua", hash: "3" }]);
  assert.deepEqual(wrapped.removed, [{ path: "a.lua", hash: "1" }]);
  assert.deepEqual(wrapped.changed, [{ path: "b.lua", beforeHash: "2", afterHash: "9" }]);
});

test("scriptDiff: malformed entries and duplicate paths are counted honestly", () => {
  const norm = normalizeScriptSnapshot([
    { path: "a.lua", hash: "1" },
    { path: "a.lua", hash: "2" },
    { path: "", hash: "x" },
    { path: "b.lua", hash: 123 },
    null,
    "junk",
  ]);
  assert.equal(norm.entries.size, 1);
  assert.equal(norm.entries.get("a.lua"), "2");
  assert.equal(norm.malformed, 4);
  assert.deepEqual(norm.duplicatePaths, ["a.lua"]);

  const r = diffScriptSnapshots({ scripts: [{ path: "a.lua", hash: "1" }, { path: "a.lua", hash: "2" }] }, []);
  assert.equal(r.removedCount, 1);
  assert.deepEqual(r.removed, [{ path: "a.lua", hash: "2" }]);
  assert.deepEqual(r.duplicatePaths, { before: ["a.lua"], after: [] });
  assert.equal(r.malformed.before, 0);
});

test("scriptDiff: maxEntries caps lists but counts stay honest", () => {
  const before = Array.from({ length: 5 }, (_, i) => ({ path: `old${i}.lua`, hash: "h" }));
  const after = Array.from({ length: 4 }, (_, i) => ({ path: `new${i}.lua`, hash: "h" }));
  const r = diffScriptSnapshots(before, after, { maxEntries: 2 });
  assert.equal(r.added.length, 2);
  assert.equal(r.removed.length, 2);
  assert.equal(r.addedCount, 4);
  assert.equal(r.removedCount, 5);
  assert.deepEqual(r.truncated, { added: true, removed: true, changed: false });
  assert.equal(r.identical, false);
});

// ------------------------------------------------------------------ pagination

test("pagination: cursor encode/decode round-trip", () => {
  for (const offset of [0, 1, 42, 999999]) {
    const c = encodeCursor(offset);
    assert.match(c, /^[A-Za-z0-9_-]+$/);
    assert.deepEqual(decodeCursor(c), { version: 1, offset });
    assert.deepEqual(tryDecodeCursor(c), { ok: true, cursor: { version: 1, offset } });
  }
  assert.notEqual(encodeCursor(1), encodeCursor(2));
});

test("pagination: tampered and invalid cursors are rejected with typed errors", () => {
  const bad = [
    "",
    "!!!not-base64!!!",
    "abc def",
    Buffer.from("not json", "utf8").toString("base64url"),
    Buffer.from(JSON.stringify([1, 2]), "utf8").toString("base64url"),
    Buffer.from(JSON.stringify({ v: 1, offset: 0, extra: true }), "utf8").toString("base64url"),
    Buffer.from(JSON.stringify({ v: 1, offset: -1 }), "utf8").toString("base64url"),
    Buffer.from(JSON.stringify({ v: 1, offset: 1.5 }), "utf8").toString("base64url"),
    Buffer.from(JSON.stringify({ v: 1, offset: "3" }), "utf8").toString("base64url"),
    Buffer.from(JSON.stringify({ version: 1, offset: 0 }), "utf8").toString("base64url"),
    "abcd", // canonical base64url but payload is not JSON
  ];
  for (const c of bad) {
    assert.throws(
      () => decodeCursor(c),
      (e: unknown) => e instanceof PaginationError && e.code === "invalid_cursor",
      `expected invalid_cursor for ${JSON.stringify(c)}`,
    );
    const safe = tryDecodeCursor(c);
    assert.equal(safe.ok, false);
    if (!safe.ok) assert.equal(safe.code, "invalid_cursor");
  }

  const v2 = Buffer.from(JSON.stringify({ v: 2, offset: 0 }), "utf8").toString("base64url");
  assert.throws(
    () => decodeCursor(v2),
    (e: unknown) => e instanceof PaginationError && e.code === "unsupported_cursor_version",
  );
  const safeV2 = tryDecodeCursor(v2);
  assert.equal(safeV2.ok, false);
  if (!safeV2.ok) assert.equal(safeV2.code, "unsupported_cursor_version");

  // Non-canonical encoding of a valid payload (padded / non-canonical tail).
  const padded = Buffer.from(JSON.stringify({ v: 1, offset: 0 }), "utf8").toString("base64") + "=";
  if (padded.includes("=") || padded.includes("+") || padded.includes("/")) {
    assert.equal(tryDecodeCursor(padded).ok, false);
  }
});

test("pagination: encodeCursor rejects invalid offsets with typed error", () => {
  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "3", null]) {
    assert.throws(
      () => encodeCursor(bad as number),
      (e: unknown) => e instanceof PaginationError && e.code === "invalid_offset",
    );
  }
});

test("pagination: full page walk preserves order, totalCount and truncation", () => {
  const all = ["a", "b", "c", "d", "e", "f", "g"];
  const seen: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  for (;;) {
    const page = paginate({ items: all, cursor, limit: 3 });
    pages++;
    assert.equal(page.totalCount, 7);
    assert.equal(page.returnedCount, page.items.length);
    assert.equal(page.truncated, page.nextCursor !== null);
    seen.push(...page.items);
    cursor = page.nextCursor;
    if (cursor === null) break;
    assert.ok(pages < 10, "cursor walk must terminate");
  }
  assert.equal(pages, 3);
  assert.deepEqual(seen, all);
  assert.deepEqual(paginate({ items: all, cursor: encodeCursor(6), limit: 3 }).items, ["g"]);
  const last = paginate({ items: all, cursor: encodeCursor(6), limit: 3 });
  assert.equal(last.truncated, false);
  assert.equal(last.nextCursor, null);
});

test("pagination: limit clamp, empty list, offset past end and limit 0", () => {
  const items = [1, 2, 3, 4, 5];
  const clamped = paginate({ items, limit: 1000, maxLimit: 2 });
  assert.equal(clamped.limit, 2);
  assert.deepEqual(clamped.items, [1, 2]);
  assert.equal(clamped.totalCount, 5);
  assert.equal(clamped.truncated, true);
  assert.equal(decodeCursor(clamped.nextCursor).offset, 2);

  const empty = paginate({ items: [], limit: 5 });
  assert.deepEqual(empty.items, []);
  assert.equal(empty.totalCount, 0);
  assert.equal(empty.truncated, false);
  assert.equal(empty.nextCursor, null);

  const past = paginate({ items, cursor: encodeCursor(5), limit: 5 });
  assert.deepEqual(past.items, []);
  assert.equal(past.totalCount, 5);
  assert.equal(past.truncated, false);
  assert.equal(past.nextCursor, null);

  const zero = paginate({ items, limit: 0 });
  assert.deepEqual(zero.items, []);
  assert.equal(zero.truncated, true);
  assert.equal(zero.nextCursor, null);
});

test("pagination: total larger than items reports upstream truncation", () => {
  const items = ["x", "y", "z"];
  const p1 = paginate({ items, total: 10, limit: 2 });
  assert.equal(p1.totalCount, 10);
  assert.equal(p1.truncated, true);
  assert.equal(p1.upstreamTruncated, true);
  assert.deepEqual(p1.items, ["x", "y"]);
  assert.equal(decodeCursor(p1.nextCursor).offset, 2);

  const p2 = paginate({ items, total: 10, limit: 2, cursor: p1.nextCursor });
  assert.deepEqual(p2.items, ["z"]);
  assert.equal(p2.truncated, true);
  assert.equal(p2.nextCursor, null); // no more local items to page through

  const small = paginate({ items, total: 1, limit: 2 });
  assert.equal(small.totalCount, 3); // never under-report held items
  assert.equal(small.truncated, true);
  assert.equal(decodeCursor(small.nextCursor).offset, 2);
});

test("pagination: invalid limit/items/cursor throw typed PaginationError", () => {
  assert.throws(
    () => paginate({ items: [1], limit: -1 }),
    (e: unknown) => e instanceof PaginationError && e.code === "invalid_limit",
  );
  assert.throws(
    () => paginate({ items: [1], limit: 1.5 }),
    (e: unknown) => e instanceof PaginationError && e.code === "invalid_limit",
  );
  assert.throws(
    () => paginate({ items: "nope" as unknown as number[], limit: 1 }),
    (e: unknown) => e instanceof PaginationError && e.code === "invalid_input",
  );
  assert.throws(
    () => paginate({ items: [1], limit: 1, total: -5 }),
    (e: unknown) => e instanceof PaginationError && e.code === "invalid_input",
  );
  assert.throws(
    () => paginate({ items: [1], limit: 1, cursor: "bogus!" }),
    (e: unknown) => e instanceof PaginationError && e.code === "invalid_cursor",
  );
});

// ------------------------------------------------------------------ reportExport

test("reportExport: Markdown report with title, sections, table, code", () => {
  const md = renderMarkdownReport({
    title: "Place\nStudy",
    subtitle: "snapshot 1",
    sections: [
      {
        heading: "Summary",
        paragraphs: ["First paragraph."],
        bullets: ["one", "two\nlines"],
        numbered: ["step a", "step b"],
      },
      {
        heading: "Table",
        level: 3,
        table: {
          columns: ["Script", "Hash | Value", "Count"],
          align: ["left", "center", "right"],
          rows: [
            ["a|b", "line1\nline2", 3],
            ["only-one"],
          ],
        },
        code: { language: "lua", text: "print(`hi`)\n\n````nested" },
      },
    ],
  });
  assert.ok(md.startsWith("# Place Study\n"));
  assert.ok(md.includes("\nsnapshot 1\n"));
  assert.ok(md.includes("## Summary"));
  assert.ok(md.includes("- one\n- two lines"));
  assert.ok(md.includes("1. step a\n2. step b"));
  assert.ok(md.includes("### Table"));
  assert.ok(md.includes("| Script | Hash \\| Value | Count |"));
  assert.ok(md.includes("| --- | :---: | ---: |"));
  assert.ok(md.includes("| a\\|b | line1<br>line2 | 3 |"));
  assert.ok(md.includes("| only-one |  |  |"));
  assert.ok(md.includes("`````lua\nprint(`hi`)\n\n````nested\n`````"));
  assert.ok(md.endsWith("\n"));
  assert.equal(escapeMarkdownTableCell("x|y\\z\nw"), "x\\|y\\\\z<br>w");
  assert.equal(escapeMarkdownTableCell(null), "");
  assert.equal(escapeMarkdownTableCell({ a: 1 }), "{\"a\":1}");
});

test("reportExport: sanitizeMermaidLabel strips quotes/brackets/newlines and truncates", () => {
  assert.equal(
    sanitizeMermaidLabel('  He said "hi" [x] {y} (z) | <b>\nnext\tline `q` ; #tag  '),
    "He said hi x y z b next line q tag",
  );
  assert.equal(sanitizeMermaidLabel("game.Workspace.Part"), "game.Workspace.Part");
  assert.equal(sanitizeMermaidLabel("路径/子节点"), "路径/子节点");
  assert.equal(sanitizeMermaidLabel(null), "");
  const long = sanitizeMermaidLabel("abcdefghijklmnopqrstuvwxyz", 10);
  assert.equal(long.length, 10);
  assert.ok(long.endsWith("..."));
  assert.ok(long.startsWith("abcdefg"));
});

test("reportExport: Mermaid generic graph emits sanitized nodes and sorted edges", () => {
  const graph = renderMermaidGraph({
    nodes: [
      { id: "b", label: 'B "quoted" [bracket]' },
      { id: "a", label: "Alpha\nline2" },
    ],
    edges: [
      { from: "b", to: "a", label: "uses | pipe" },
      { from: "a", to: "b" },
    ],
  });
  const lines = graph.split("\n");
  assert.equal(lines[0], "graph TD");
  assert.ok(lines.includes('  n0["Alpha line2"]'));
  assert.ok(lines.includes('  n1["B quoted bracket"]'));
  assert.ok(lines.includes('  n0 --> n1'));
  assert.ok(lines.includes('  n1 -->|"uses pipe"| n0'));
  // No raw quotes/brackets/newlines survive from labels into the diagram body.
  for (const line of lines.slice(1)) {
    assert.ok(!line.includes("bracket]"));
    assert.ok(!line.includes('"B "'));
  }
  // Deterministic regardless of input order.
  const reordered = renderMermaidGraph({
    nodes: [
      { id: "a", label: "Alpha\nline2" },
      { id: "b", label: 'B "quoted" [bracket]' },
    ],
    edges: [
      { from: "a", to: "b" },
      { from: "b", to: "a", label: "uses | pipe" },
    ],
  });
  assert.equal(reordered, graph);
  assert.equal(renderMermaidGraph(null), "graph TD");
});

test("reportExport: Mermaid reference graph and explorer tree payloads", () => {
  const byRemote = new Map([
    [
      "BuyItem",
      [
        { script: "game.ReplicatedStorage.Shop", method: "FireServer" },
        { script: "game.ReplicatedStorage.Shop", method: "InvokeServer" },
        { script: "game.StarterPlayer.UI", method: "FireServer" },
      ],
    ],
    ["SellItem", [{ script: "game.ReplicatedStorage.Shop", method: "FireServer" }]],
  ]);
  const refMd = renderMermaidGraph({ byRemote });
  const refLines = refMd.split("\n");
  assert.equal(refLines[0], "graph TD");
  const nodes = refLines.filter((l) => l.includes('["'));
  const edges = refLines.filter((l) => l.includes("-->"));
  assert.equal(nodes.length, 4); // Shop, UI, BuyItem, SellItem
  assert.ok(refLines.some((l) => l.includes('["BuyItem"]')));
  assert.ok(refLines.some((l) => l.includes('["game.StarterPlayer.UI"]')));
  assert.equal(edges.length, 4);
  assert.ok(edges.some((l) => l.includes('-->|"InvokeServer"|')));
  assert.ok(edges.some((l) => l.includes('-->|"FireServer"|')));
  // Record-shaped byRemote behaves the same as Map-shaped.
  const asRecord = renderMermaidGraph({
    byRemote: {
      BuyItem: [
        { script: "game.ReplicatedStorage.Shop", method: "FireServer" },
        { script: "game.ReplicatedStorage.Shop", method: "InvokeServer" },
        { script: "game.StarterPlayer.UI", method: "FireServer" },
      ],
      SellItem: [{ script: "game.ReplicatedStorage.Shop", method: "FireServer" }],
    },
  });
  assert.equal(asRecord, refMd);

  const tree = renderMermaidGraph({
    name: "game",
    class: "DataModel",
    path: "game",
    children: [
      {
        name: 'Workspace "main"',
        class: "Workspace",
        path: "game.Workspace",
        children: [{ name: "Part", class: "Part", path: "game.Workspace.Part" }],
      },
    ],
  });
  const treeLines = tree.split("\n");
  assert.ok(treeLines.includes('  n0["game: DataModel"]'));
  assert.ok(treeLines.some((l) => l.includes('["Workspace main: Workspace"]')));
  assert.ok(treeLines.some((l) => l.includes('["Part: Part"]')));
  assert.equal(treeLines.filter((l) => l.includes("-->")).length, 2);

  const md = renderMarkdownReport({
    title: "Graph",
    sections: [{ heading: "Edges", mermaid: { nodes: [{ id: "x", label: "X" }], edges: [] } }],
  });
  assert.ok(md.includes("## Edges\n\n```mermaid\ngraph TD\n  n0[\"X\"]\n```"));
});

// ------------------------------------------------------------------ fanout

test("fanout: read-only allows connected clients with zero cost", () => {
  const client = (clientKey: string, extra: Record<string, unknown> = {}) => ({
    clientKey,
    connected: true,
    ready: true,
    attached: true,
    state: "connected",
    ...extra,
  });
  const plan = planFanout({
    clients: [client("zeta#1"), client("alpha#2"), client("beta#3")],
    tier: "read-only",
  });
  assert.equal(plan.tier, "read-only");
  assert.equal(plan.requiresConfirmation, false);
  assert.equal(plan.estimatedCost, 0);
  assert.equal(plan.allowedCount, 3);
  assert.equal(plan.refusedCount, 0);
  assert.deepEqual(plan.reasons, {});
  assert.deepEqual(plan.targets.map((t) => t.clientKey), ["alpha#2", "beta#3", "zeta#1"]);
  for (const t of plan.targets) {
    assert.equal(t.allowed, true);
    assert.equal(t.reason, undefined);
    assert.equal(t.estimatedCost, 0);
  }
});

test("fanout: destructive refuses without confirm and allows with confirm", () => {
  const clients = [
    { clientKey: "c1", connected: true, state: "connected" },
    { clientKey: "c2", connected: true, state: "connected" },
  ];
  const refused = planFanout({ clients, tier: "destructive" });
  assert.equal(refused.requiresConfirmation, true);
  assert.equal(refused.confirmed, false);
  assert.equal(refused.allowedCount, 0);
  assert.equal(refused.refusedCount, 2);
  assert.equal(refused.reasons["confirmation_required"], 2);
  for (const t of refused.targets) {
    assert.equal(t.allowed, false);
    assert.equal(t.reason, "confirmation_required");
    assert.equal(t.estimatedCost, 1);
  }
  const confirmed = planFanout({ clients, tier: "destructive", confirm: true });
  assert.equal(confirmed.confirmed, true);
  assert.equal(confirmed.allowedCount, 2);
  assert.equal(confirmed.refusedCount, 0);

  // confirmation_required takes precedence over budget/offline refusals.
  const both = planFanout({
    clients: [{ clientKey: "c1", connected: false, state: "offline" }],
    tier: "destructive",
    budgets: { "c1": { remaining: 0, retryAfterMs: 250 } },
  });
  assert.equal(both.targets[0]?.reason, "confirmation_required");
});

test("fanout: per-client rate budgets refuse over-budget targets with retryAfterMs", () => {
  const clients = [
    { clientKey: "c1", connected: true, state: "connected" },
    { clientKey: "c2", connected: true, state: "connected" },
    { clientKey: "c3", connected: true, state: "connected" },
  ];
  const plan = planFanout({
    clients,
    tier: "mutating",
    estimatedCost: 2,
    budgets: {
      c1: { remaining: 5, capacity: 10 },
      c2: { remaining: 1, retryAfterMs: 4000, capacity: 10 },
    },
    defaultBudget: { remaining: 2 },
  });
  const byKey = new Map(plan.targets.map((t) => [t.clientKey, t]));
  assert.equal(byKey.get("c1")?.allowed, true);
  assert.equal(byKey.get("c1")?.estimatedCost, 2);
  assert.equal(byKey.get("c2")?.allowed, false);
  assert.equal(byKey.get("c2")?.reason, "rate_limited");
  assert.equal(byKey.get("c2")?.retryAfterMs, 4000);
  assert.equal(byKey.get("c3")?.allowed, true); // defaultBudget has exactly enough
  assert.equal(plan.allowedCount, 2);
  assert.equal(plan.refusedCount, 1);
  assert.deepEqual(plan.reasons, { rate_limited: 1 });

  // Map-shaped budgets work too.
  const withMap = planFanout({
    clients,
    tier: "mutating",
    budgets: new Map([
      ["c1", { remaining: 0, retryAfterMs: 1000 }],
      ["c2", { remaining: 10 }],
      ["c3", { remaining: 1 }],
    ]),
  });
  const mapByKey = new Map(withMap.targets.map((t) => [t.clientKey, t]));
  assert.equal(mapByKey.get("c1")?.reason, "rate_limited");
  assert.equal(mapByKey.get("c1")?.retryAfterMs, 1000);
  assert.equal(mapByKey.get("c2")?.allowed, true);
  assert.equal(mapByKey.get("c3")?.allowed, true); // cost 1 fits remaining 1
});

test("fanout: offline / unattached / not-ready refusals and options", () => {
  const clients = [
    { clientKey: "ok", connected: true, attached: true, ready: true, state: "connected" },
    { clientKey: "off", connected: false, attached: false, ready: false, state: "offline" },
    { clientKey: "att", connected: true, attached: false, ready: true, state: "connected" },
    { clientKey: "rdy", connected: true, attached: true, ready: false, state: "connected" },
  ];
  const base = planFanout({ clients, tier: "read-only" });
  const byKey = new Map(base.targets.map((t) => [t.clientKey, t]));
  assert.equal(byKey.get("ok")?.allowed, true);
  assert.equal(byKey.get("off")?.reason, "client_offline");
  assert.equal(byKey.get("att")?.allowed, true); // not required by default
  assert.equal(byKey.get("rdy")?.allowed, true);
  assert.deepEqual(base.reasons, { client_offline: 1 });

  const strict = planFanout({ clients, tier: "read-only", requireAttached: true, requireReady: true });
  const strictByKey = new Map(strict.targets.map((t) => [t.clientKey, t]));
  assert.equal(strictByKey.get("ok")?.allowed, true);
  assert.equal(strictByKey.get("off")?.reason, "client_offline");
  assert.equal(strictByKey.get("att")?.reason, "client_not_attached");
  assert.equal(strictByKey.get("rdy")?.reason, "client_not_ready");
  assert.deepEqual(strict.reasons, { client_not_attached: 1, client_not_ready: 1, client_offline: 1 });

  const allowedOffline = planFanout({ clients: [clients[1]!], tier: "read-only", allowOffline: true });
  assert.equal(allowedOffline.targets[0]?.allowed, true);
});

test("fanout: targets filter, malformed/duplicate entries and invalid data", () => {
  const clients = [
    { clientKey: "c1", connected: true },
    { clientKey: "c1", connected: false }, // duplicate: first wins
    { clientKey: "c2", connected: true },
    { connected: true }, // missing key
    null,
    { clientKey: 42, connected: true },
    { clientKey: "c3", connected: true },
  ];
  const plan = planFanout({ clients: clients as never, tier: "read-only", targets: ["c3", "c1", "ghost", "c1"] });
  assert.equal(plan.malformedIgnored, 3);
  assert.equal(plan.duplicatesIgnored, 1);
  assert.equal(plan.totalClients, 3);
  assert.equal(plan.plannedCount, 2);
  assert.equal(plan.excludedByFilter, 1);
  assert.deepEqual(plan.targets.map((t) => t.clientKey), ["c1", "c3"]);
  assert.equal(plan.targets[0]?.allowed, true); // first c1 entry (connected) won
  assert.deepEqual(plan.unmatchedTargets, ["ghost"]);

  const invalidCost = planFanout({ clients: [{ clientKey: "c1", connected: true }], tier: "mutating", estimatedCost: -2 });
  assert.equal(invalidCost.targets[0]?.reason, "invalid_cost");
  assert.equal(invalidCost.refusedCount, 1);

  const invalidBudget = planFanout({
    clients: [{ clientKey: "c1", connected: true }],
    tier: "mutating",
    budgets: { c1: { remaining: Number.NaN } },
  });
  assert.equal(invalidBudget.targets[0]?.reason, "invalid_budget");
  assert.equal(invalidBudget.targets[0]?.allowed, false);

  const invalidTier = planFanout({
    clients: [{ clientKey: "c1", connected: true }],
    tier: "yolo" as never,
  });
  assert.equal(invalidTier.targets[0]?.reason, "invalid_tier");
  assert.equal(invalidTier.requiresConfirmation, false);

  // Missing budget means no rate-budget restriction (allowed).
  const noBudget = planFanout({ clients: [{ clientKey: "c1", connected: true }], tier: "mutating" });
  assert.equal(noBudget.targets[0]?.allowed, true);
});

test("fanout: pure and deterministic (inputs not mutated)", () => {
  const clients = Object.freeze([
    Object.freeze({ clientKey: "b", connected: true, state: "connected" }),
    Object.freeze({ clientKey: "a", connected: true, state: "connected" }),
  ]);
  const budgets = Object.freeze({ a: Object.freeze({ remaining: 0, retryAfterMs: 50 }) });
  const input = { clients, tier: "destructive" as const, confirm: true, budgets };
  const first = planFanout(input);
  const second = planFanout(input);
  assert.deepEqual(first, second);
  assert.deepEqual(first.targets.map((t) => t.clientKey), ["a", "b"]);
  assert.equal(budgets.a.remaining, 0);
  assert.equal(budgets.a.retryAfterMs, 50);
  assert.equal(first.targets.find((t) => t.clientKey === "a")?.reason, "rate_limited");
  assert.equal(first.targets.find((t) => t.clientKey === "b")?.allowed, true);
});
