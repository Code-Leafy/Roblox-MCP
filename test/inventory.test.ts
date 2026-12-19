// Inventory presentation tests. Pure TS, plain-object fixtures.
// Run: npm run build && node --experimental-strip-types --test test/inventory.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  REMOTE_CLASSES,
  buildRemoteInventory,
  buildScriptInventory,
  renderRemoteInventory,
  renderScriptInventory,
} from "../dist/analyze/inventory.js";

// ---------------------------------------------------------------- remotes
test("UnreliableRemoteEvent is first-class, labeled and counted separately from RemoteEvent", () => {
  const inv = buildRemoteInventory([
    { name: "Buy", class: "RemoteEvent", path: "game.ReplicatedStorage.Remotes.Buy" },
    { name: "Ping", class: "UnreliableRemoteEvent", path: "game.ReplicatedStorage.Remotes.Ping" },
  ]);
  assert.equal(inv.total, 2);
  assert.deepEqual(inv.byClass, { RemoteEvent: 1, UnreliableRemoteEvent: 1 });
  assert.deepEqual(inv.groups.map((g) => g.key), [
    "ReplicatedStorage|Remotes|RemoteEvent",
    "ReplicatedStorage|Remotes|UnreliableRemoteEvent",
  ]);
  for (const g of inv.groups) {
    assert.equal(g.remotes[0]!.className, g.className);
  }
  const md = renderRemoteInventory(inv, { format: "markdown" });
  assert.match(md, /`UnreliableRemoteEvent`/);
  assert.match(md, /UnreliableRemoteEvent 1/);
  assert.ok(md.indexOf("RemoteEvent") >= 0);
  assert.ok(md.indexOf("UnreliableRemoteEvent") > md.indexOf("RemoteEvent"));
  assert.ok(REMOTE_CLASSES.includes("UnreliableRemoteEvent"));
});

test("group keys are service|folder|class, folder empty when parent is the service", () => {
  const inv = buildRemoteInventory([
    { name: "Direct", class: "RemoteEvent", path: "game.ReplicatedStorage.Direct" },
    { name: "Nested", className: "RemoteFunction", path: "game.Workspace.Map.Doors.Nested" },
  ]);
  const keys = inv.groups.map((g) => g.key);
  assert.ok(keys.includes("ReplicatedStorage||RemoteEvent"));
  assert.ok(keys.includes("Workspace|Map/Doors|RemoteFunction"));
  const direct = inv.groups.find((g) => g.key === "ReplicatedStorage||RemoteEvent")!;
  assert.equal(direct.folderPath, "");
  assert.equal(direct.service, "ReplicatedStorage");
  assert.equal(direct.remotes[0]!.path, "game://ReplicatedStorage/Direct");
});

test("service|folder|class grouping from explicit service/folder fields", () => {
  const inv = buildRemoteInventory([
    { name: "A", className: "RemoteEvent", service: "ReplicatedStorage", folderPath: "Remotes/Admin" },
    { name: "B", className: "UnreliableRemoteEvent", service: "ReplicatedStorage", folderPath: "Remotes/Admin" },
  ]);
  assert.deepEqual(inv.groups.map((g) => g.key), [
    "ReplicatedStorage|Remotes/Admin|RemoteEvent",
    "ReplicatedStorage|Remotes/Admin|UnreliableRemoteEvent",
  ]);
  assert.equal(inv.groups[0]!.count, 1);
});

test("deterministic sorting independent of input order", () => {
  const items = [
    { name: "Zed", class: "BindableEvent", path: "game.Produced.X.Zed" },
    { name: "alpha", class: "RemoteEvent", path: "game.ReplicatedStorage.Remotes.alpha" },
    { name: "Beta", class: "RemoteEvent", path: "game.ReplicatedStorage.Remotes.Beta" },
    { name: "Ping", class: "UnreliableRemoteEvent", path: "game.ReplicatedStorage.Remotes.Ping" },
    { name: "Get", class: "RemoteFunction", path: "game.Workspace.Get" },
  ];
  const a = buildRemoteInventory(items);
  const b = buildRemoteInventory([...items].reverse());
  assert.deepEqual(a, b);
  assert.deepEqual(a.groups.map((g) => g.key), [
    "Workspace||RemoteFunction",
    "ReplicatedStorage|Remotes|RemoteEvent",
    "ReplicatedStorage|Remotes|UnreliableRemoteEvent",
    "Produced|X|BindableEvent",
  ]);
  const ev = a.groups.find((g) => g.className === "RemoteEvent")!;
  assert.deepEqual(ev.remotes.map((r) => r.name), ["alpha", "Beta"]);
});

// ---------------------------------------------------------------- scripts
test("virtual-FS game:// paths from nested tree payloads, decoded names and [k] duplicates", () => {
  const nested = {
    name: "game", class: "DataModel", children: [
      { name: "ReplicatedStorage", class: "ReplicatedStorage", children: [
        { name: "Admin Panel", class: "Folder", children: [
          { name: "Combat", class: "ModuleScript" },
        ] },
      ] },
      { name: "ServerScriptService", class: "ServerScriptService", children: [
        { name: "Main", class: "Script" },
        { name: "Main", class: "Script" },
      ] },
    ],
  };
  const inv = buildScriptInventory([nested]);
  assert.equal(inv.total, 3);
  const paths = inv.files.map((f) => f.vpath).sort();
  assert.deepEqual(paths, [
    "game://ReplicatedStorage/Admin%20Panel/Combat",
    "game://ServerScriptService/Main[1]",
    "game://ServerScriptService/Main[2]",
  ]);
  const combat = inv.files.find((f) => f.name === "Combat")!;
  assert.equal(combat.parentPath, "game://ReplicatedStorage/Admin%20Panel");
  assert.equal(combat.className, "ModuleScript");
  assert.ok(inv.files.some((f) => f.name === "Main" && f.vpath.endsWith("Main[2]")));
  assert.deepEqual(inv.byParent, {
    "game://ReplicatedStorage/Admin%20Panel": 1,
    "game://ServerScriptService": 2,
  });
});

test("flat script entries with loader dotted paths also produce game:// vpaths", () => {
  const inv = buildScriptInventory([
    { name: "Client", class: "LocalScript", path: "game.StarterPlayer.StarterPlayerScripts.Client" },
    "game.ServerScriptService.Old",
  ]);
  assert.equal(inv.total, 2);
  assert.ok(inv.files.some((f) => f.vpath === "game://StarterPlayer/StarterPlayerScripts/Client"));
  assert.ok(inv.files.some((f) => f.vpath === "game://ServerScriptService/Old"));
  assert.equal(inv.files[0]!.vpath <= inv.files[1]!.vpath, true);
});

test("sourceAvailable and sourceSize map from payload flags and source strings", () => {
  const inv = buildScriptInventory([
    { name: "A", class: "Script", path: "game.Workspace.A", hasSource: true, sourceSize: 123 },
    { name: "B", class: "ModuleScript", path: "game.Workspace.B", hasSource: false },
    { name: "C", class: "Script", path: "game.Workspace.C", decompiled: "print(1)" },
    { name: "D", class: "Script", path: "game.Workspace.D", chars: 42 },
  ]);
  const byName = new Map(inv.files.map((f) => [f.name, f]));
  const a = byName.get("A")!;
  assert.equal(a.sourceAvailable, true);
  assert.equal(a.sourceSize, 123);
  assert.equal(byName.get("B")!.sourceAvailable, false);
  assert.equal(byName.get("B")!.sourceSize, undefined);
  const c = byName.get("C")!;
  assert.equal(c.sourceAvailable, true);
  assert.equal(c.sourceSize, "print(1)".length);
  const d = byName.get("D")!;
  assert.equal(d.sourceAvailable, true);
  assert.equal(d.sourceSize, 42);
});

// ---------------------------------------------------------------- empty / errors
test("empty inventories return zero totals and render explicit emptiness", () => {
  const r = buildRemoteInventory([]);
  const s = buildScriptInventory([]);
  assert.deepEqual(r, { groups: [], total: 0, byClass: {}, truncated: false, errors: [] });
  assert.deepEqual(s, { files: [], byParent: {}, total: 0, truncated: false, errors: [] });
  assert.match(renderRemoteInventory(r), /no remotes/);
  assert.match(renderScriptInventory(s), /no scripts/);
  assert.match(renderScriptInventory(s, { format: "markdown" }), /no scripts/);
});

test("malformed entries are skipped, counted and never throw", () => {
  const r = buildRemoteInventory([null, 42, {}, [], "game.X.Y", { name: 3, class: "RemoteEvent" }, { name: "Ok", class: "RemoteEvent", path: "game.Workspace.Ok" }]);
  assert.equal(r.total, 2); // string path + valid object
  assert.ok(r.errors.length >= 3);
  assert.ok(r.groups.some((g) => g.remotes.some((x) => x.name === "Ok")));
  const s = buildScriptInventory([undefined, { name: {}, class: "Script" }, { name: "Good", class: "Script", path: "game.Workspace.Good" }]);
  assert.equal(s.total, 1);
  assert.ok(s.errors.length >= 1);
  // Non-array input is tolerated too.
  assert.equal(buildRemoteInventory({ remotes: [{ name: "W", class: "RemoteEvent", path: "game.Workspace.W" }] } as any).total, 1);
});

// ---------------------------------------------------------------- rendering budgets
test("renderers honor maxChars and always announce truncation", () => {
  const inv = buildRemoteInventory(
    Array.from({ length: 30 }, (_, i) => ({ name: `R${i}`, class: "RemoteEvent", path: `game.ReplicatedStorage.Remotes.R${i}` })),
  );
  const small = renderRemoteInventory(inv, { maxChars: 120 });
  assert.ok(small.length <= 120, `got ${small.length}`);
  assert.match(small, /truncated/);
  const md = renderScriptInventory(buildScriptInventory([
    { name: "Main", class: "Script", path: "game.ServerScriptService.Main" },
    { name: "Util", class: "ModuleScript", path: "game.ServerScriptService.Util" },
  ]), { format: "markdown", maxChars: 90 });
  assert.ok(md.length <= 90, `got ${md.length}`);
  assert.match(md, /truncated/);
  const full = renderRemoteInventory(inv, { maxChars: 48000 });
  assert.equal(full.includes("… (truncated"), false);
  assert.match(full, /truncated=false/);
});

test("renderers tolerate invalid arguments without throwing", () => {
  assert.equal(typeof renderRemoteInventory(null as any), "string");
  assert.equal(typeof renderScriptInventory(undefined as any, { format: "markdown" }), "string");
});
