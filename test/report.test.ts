import { test } from "node:test";
import assert from "node:assert/strict";
import { renderReport } from "../src/analyze/report.ts";

const TITLES = [
  "1. Header",
  "2. Summary",
  "3. Remotes",
  "4. Scripts",
  "5. Services & top-level tree",
  "6. Outline highlights",
  "7. URLs & endpoints",
  "8. GUI surfaces",
  "9. Truncations & notes",
];

function populated() {
  return {
    schemaVersion: 1 as const,
    placeId: "1234567890",
    updatedAt: "2026-12-17T15:00:00Z",
    meta: { placeName: "Test Place", universeId: 42, capturedAt: "2026-12-17T15:00:00Z" },
    inventories: {
      scripts: ["game://ReplicatedStorage/Modules/Combat", "game://ServerScriptService/Main"],
      remotes: ["game://ReplicatedStorage/Remotes/Buy"],
      urls: ["https://example.com/api", "not-a-url"],
      services: ["ReplicatedStorage", "ServerScriptService", "Workspace"],
      tags: ["combat"],
      gui: ["game://StarterGui/Hud"],
      modules: ["Combat"],
      constants: { strings: ["hello"], numbers: [1, 2.5] },
    },
    truncated: false,
    truncatedKinds: [],
  };
}

test("empty profile skeleton: all 9 sections in pinned order, no-data notes", () => {
  const r = renderReport(null);
  let last = -1;
  for (const t of TITLES) {
    const idx = r.markdown.indexOf(`## ${t}`);
    assert.ok(idx > last, `heading ${t} present and ordered`);
    last = idx;
  }
  assert.equal(r.sections.length, 9);
  assert.match(r.markdown, /no data/i);
  assert.ok(r.markdown.length > 0);
});

test("empty object profile also yields skeleton", () => {
  const r = renderReport({});
  for (const t of TITLES) assert.ok(r.markdown.includes(`## ${t}`), t);
  assert.match(r.markdown, /no data/i);
});

test("populated fixture: TOC anchors + headings order + content", () => {
  const r = renderReport(populated(), {
    treeText: 'DataModel "game" ×3\n  Workspace "Workspace" ×0',
    remotes: [
      { path: "game://ReplicatedStorage/Remotes/Buy", className: "RemoteEvent", name: "Buy" },
      { path: "game://ReplicatedStorage/Remotes/Sell", className: "RemoteEvent", name: "Sell" },
    ],
    scripts: [
      {
        path: "game://ReplicatedStorage/Modules/Combat",
        analysis: {
          stats: { chars: 412, lines: 19 },
          remoteCalls: [{ receiver: "rem", method: "FireServer", literalArg: "Hit" }],
          signals: [{ receiver: "a.CharacterAdded" }],
          exports: { returnedTable: { members: [{ name: "Hit" }, { name: "VERSION" }] } },
          topLevel: [{ kind: "function", name: "Hit" }],
          requires: [{ target: "script.Parent.Util" }],
          services: [{ name: "ReplicatedStorage" }],
          renames: [{ original: "r", suggested: "svc_ReplicatedStorage" }],
        },
      },
    ],
  });
  // TOC with anchor links, before first section heading.
  assert.ok(r.markdown.includes("- [1. Header](#1-header)"));
  assert.ok(r.markdown.includes("- [3. Remotes](#3-remotes)"));
  assert.ok(r.markdown.includes("- [5. Services & top-level tree](#5-services--top-level-tree)"));
  assert.ok(r.markdown.indexOf("Contents") < r.markdown.indexOf("## 1. Header"));
  let last = -1;
  for (const t of TITLES) {
    const idx = r.markdown.indexOf(`## ${t}`);
    assert.ok(idx > last, t);
    last = idx;
  }
  assert.ok(r.markdown.includes("Test Place"));
  assert.ok(r.markdown.includes("1234567890"));
  assert.ok(r.markdown.includes("| Remote | Class | Path | Listeners |"));
  assert.ok(r.markdown.includes("game://ReplicatedStorage/Remotes/Buy"));
  assert.ok(r.markdown.includes("| Script | Class | Chars | Lines |"));
  assert.ok(r.markdown.includes("Combat"));
  assert.ok(r.markdown.includes('DataModel "game" ×3'));
  assert.ok(r.markdown.includes("svc_ReplicatedStorage (orig: r)"));
  assert.ok(r.markdown.includes("https://example.com/api"));
  assert.ok(!r.markdown.includes("not-a-url"));
  assert.equal(r.errors.length, 0, JSON.stringify(r.errors));
});

test("budgets respected: chars and lines within global caps, per-section truncation markers", () => {
  const manyRemotes = Array.from({ length: 500 }, (_, i) => ({
    path: `game://ReplicatedStorage/Remotes/VeryLongRemoteName${i}`,
    className: "RemoteEvent",
    name: `VeryLongRemoteName${i}`,
  }));
  const manyScripts = Array.from({ length: 300 }, (_, i) => ({
    path: `game://ServerScriptService/Scripts/ScriptNumber${i}`,
  }));
  const r = renderReport(populated(), { remotes: manyRemotes, scripts: manyScripts });
  assert.ok(r.markdown.length <= 24000, `chars ${r.markdown.length} <= 24000`);
  assert.ok(r.markdown.split("\n").length <= 300, `lines ${r.markdown.split("\n").length} <= 300`);
  assert.equal(r.truncated, true);
  assert.match(r.markdown, /…truncated \d+ more \(budget\)/);
  assert.ok(r.sections.some((s) => s.truncated));
  // Section chars are positive for emitted sections.
  for (const s of r.sections) assert.ok(s.chars >= 0);

  const small = renderReport(populated(), { remotes: manyRemotes, maxChars: 3000, maxLines: 60 });
  assert.ok(small.markdown.length <= 3000, `small chars ${small.markdown.length} <= 3000`);
  assert.ok(small.markdown.split("\n").length <= 60, `small lines ${small.markdown.split("\n").length} <= 60`);
});

test("determinism: two renders identical, no generated timestamps", () => {
  const a = renderReport(populated(), { treeText: "tree" });
  const b = renderReport(populated(), { treeText: "tree" });
  assert.equal(a.markdown, b.markdown);
  assert.deepEqual(a.sections, b.sections);
});

test("malformed fields tolerated: never throws, errors reported", () => {
  const bad = {
    placeId: 12345,
    meta: "nope",
    inventories: {
      scripts: "oops",
      remotes: [42, null, { name: "Ok" }, { weird: true }],
      urls: 7,
      services: null,
      gui: {},
      modules: [true],
      constants: { strings: "x", numbers: [1, "x", null] },
    },
    truncatedKinds: "scripts",
  } as unknown as Parameters<typeof renderReport>[0];
  let r: ReturnType<typeof renderReport> | undefined;
  assert.doesNotThrow(() => { r = renderReport(bad, { treeText: 42 as unknown as string, maxChars: -5 as unknown as number }); });
  assert.ok(r);
  assert.ok(r.markdown.includes("## 1. Header"));
  assert.ok(r.errors.length > 0);
  // Wild inputs
  for (const v of [undefined, null, 42, "str", [], { inventories: [] }]) {
    assert.doesNotThrow(() => renderReport(v as Parameters<typeof renderReport>[0], { remotes: 99 as unknown, scripts: "x" as unknown as [] }));
  }
});
