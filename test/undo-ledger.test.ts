// Tests for src/multi/undoLedger.ts (UndoLedger: record / undoLast inverse
// specs per action, clientKey filtering, capacity eviction, atomic JSON
// persistence round-trip, corrupt-store tolerance).
// Run: node --experimental-strip-types --test test/undo-ledger.test.ts
// Erasable TS only (interfaces / type annotations / `as`) for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { UndoLedger, UndoLedgerError, isUndoLedgerError } from "../src/multi/undoLedger.ts";
import type { UndoEntry, UndoSpec } from "../src/multi/undoLedger.ts";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), "undo-ledger-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// record / list / undoLast inverse semantics
// ---------------------------------------------------------------------------

test("record returns the stored entry with generated id + ts; list is newest-first copies", () => {
  const ledger = new UndoLedger();
  const before = Date.now();
  const e1 = ledger.record({ tool: "set_properties", targetPath: "Workspace.Part", action: "set_properties", before: { Name: "Old" }, after: { Name: "New" } });
  const e2 = ledger.record({ tool: "create_instance", targetPath: "Workspace.New", action: "create", createdClass: "Part", after: { Name: "New" } });
  const after = Date.now();

  assert.equal(typeof e1.id, "string");
  assert.ok(e1.id.length > 0);
  assert.equal(typeof e1.ts, "number");
  assert.ok(e1.ts >= before && e1.ts <= after);
  assert.equal(e1.tool, "set_properties");
  assert.equal(e1.targetPath, "Workspace.Part");
  assert.equal(e1.action, "set_properties");
  assert.deepEqual(e1.before, { Name: "Old" });
  assert.deepEqual(e1.after, { Name: "New" });
  assert.notEqual(e1.id, e2.id);

  const listed = ledger.list();
  assert.equal(listed.length, 2);
  assert.equal(listed[0]!.id, e2.id, "newest first");
  assert.equal(listed[1]!.id, e1.id);
  assert.equal(ledger.list(1).length, 1);
  assert.equal(ledger.list(0).length, 0);

  // returned / listed entries are defensive copies
  listed[0]!.targetPath = "Mutated";
  assert.equal(ledger.list()[0]!.targetPath, "Workspace.New");
});

test("undoLast: set_properties inverse restores the before property map", () => {
  const ledger = new UndoLedger();
  ledger.record({
    tool: "set_properties",
    targetPath: "Workspace.Part",
    action: "set_properties",
    before: { Name: "Before", Transparency: 0.25 },
    after: { Name: "After", Transparency: 1 },
  });
  const spec = ledger.undoLast();
  assert.deepEqual(spec, {
    action: "set_properties",
    targetPath: "Workspace.Part",
    properties: { Name: "Before", Transparency: 0.25 },
  });
  // popped: nothing left
  assert.equal(ledger.list().length, 0);
  assert.equal(ledger.undoLast(), null);
});

test("undoLast: set_properties without a before object yields empty properties", () => {
  const ledger = new UndoLedger();
  ledger.record({ tool: "set_properties", targetPath: "Workspace.X", action: "set_properties", before: "not-an-object" });
  const spec = ledger.undoLast();
  assert.deepEqual(spec, { action: "set_properties", targetPath: "Workspace.X", properties: {} });
});

test("undoLast: create inverse is destroy at the same targetPath", () => {
  const ledger = new UndoLedger();
  ledger.record({
    tool: "create_instance",
    targetPath: "Workspace.Folder/Part",
    action: "create",
    createdClass: "Part",
    after: { Name: "Part", Size: [4, 1, 2] },
  });
  const spec = ledger.undoLast();
  assert.deepEqual(spec, { action: "destroy", targetPath: "Workspace.Folder/Part" });
  assert.equal("properties" in spec!, false);
  assert.equal("className" in spec!, false);
});

test("undoLast: destroy inverse is create with className from createdClass or before", () => {
  const ledger = new UndoLedger();
  ledger.record({
    tool: "destroy_instance",
    targetPath: "Workspace.Model",
    action: "destroy",
    createdClass: "Model",
    before: { Name: "Model" },
  });
  assert.deepEqual(ledger.undoLast(), { action: "create", targetPath: "Workspace.Model", className: "Model" });

  // fallback: className from before.className when createdClass is absent
  ledger.record({
    tool: "destroy_instance",
    targetPath: "Workspace.Part",
    action: "destroy",
    before: { className: "Part", Name: "P" },
  });
  assert.deepEqual(ledger.undoLast(), { action: "create", targetPath: "Workspace.Part", className: "Part" });

  // fallback: before.ClassName
  ledger.record({
    tool: "destroy_instance",
    targetPath: "Workspace.Other",
    action: "destroy",
    before: { ClassName: "Folder" },
  });
  assert.deepEqual(ledger.undoLast(), { action: "create", targetPath: "Workspace.Other", className: "Folder" });

  // no class info at all: inverse create without className
  ledger.record({ tool: "destroy_instance", targetPath: "Workspace.Unknown", action: "destroy" });
  const spec = ledger.undoLast();
  assert.deepEqual(spec, { action: "create", targetPath: "Workspace.Unknown" });
  assert.equal("className" in spec!, false);
});

// ---------------------------------------------------------------------------
// clientKey filtering, stack ordering, capacity eviction
// ---------------------------------------------------------------------------

test("undoLast(clientKey): pops the newest entry for that client, leaving others intact", () => {
  const ledger = new UndoLedger();
  ledger.record({ tool: "t", clientKey: "clientA", targetPath: "A.1", action: "create", createdClass: "Part" });
  ledger.record({ tool: "t", clientKey: "clientB", targetPath: "B.1", action: "create", createdClass: "Part" });
  ledger.record({ tool: "t", clientKey: "clientA", targetPath: "A.2", action: "set_properties", before: { Name: "a2" } });

  const forA = ledger.undoLast("clientA");
  assert.deepEqual(forA, { action: "set_properties", targetPath: "A.2", properties: { Name: "a2" } });
  // global newest is now B.1 (A.1 still below it)
  const next = ledger.undoLast();
  assert.deepEqual(next, { action: "destroy", targetPath: "B.1" });
  assert.deepEqual(ledger.list().map((e) => e.targetPath), ["A.1"]);
  // unknown client -> null, nothing popped
  assert.equal(ledger.undoLast("clientZ"), null);
  assert.equal(ledger.list().length, 1);
  assert.deepEqual(ledger.undoLast("clientA"), { action: "destroy", targetPath: "A.1" });
  assert.equal(ledger.list().length, 0);
});

test("capacity evicts oldest entries first", () => {
  const ledger = new UndoLedger({ capacity: 3 });
  assert.equal(ledger.capacity, 3);
  for (let i = 1; i <= 5; i++) {
    ledger.record({ tool: "t", targetPath: `W.P${i}`, action: "create", createdClass: "Part" });
  }
  const paths = ledger.list().map((e) => e.targetPath);
  assert.deepEqual(paths, ["W.P5", "W.P4", "W.P3"]);
  // undo walks newest -> oldest within the retained window
  assert.deepEqual(ledger.undoLast(), { action: "destroy", targetPath: "W.P5" });
  assert.deepEqual(ledger.undoLast(), { action: "destroy", targetPath: "W.P4" });
  assert.deepEqual(ledger.undoLast(), { action: "destroy", targetPath: "W.P3" });
  assert.equal(ledger.undoLast(), null);
});

test("record validates input and throws UndoLedgerError('invalid_entry')", () => {
  const ledger = new UndoLedger();
  const bad: unknown[] = [
    null,
    { tool: "", targetPath: "W.P", action: "create" },
    { tool: "t", targetPath: "", action: "create" },
    { tool: "t", targetPath: "W.P", action: "explode" },
    { tool: "t", targetPath: "W.P", action: "create", clientKey: 42 },
    { tool: "t", targetPath: "W.P", action: "create", placeId: NaN },
  ];
  for (const input of bad) {
    let caught: unknown;
    try {
      ledger.record(input as never);
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof UndoLedgerError, `expected UndoLedgerError for ${JSON.stringify(input)}`);
    assert.equal(isUndoLedgerError(caught), true);
    assert.equal((caught as UndoLedgerError).code, "invalid_entry");
  }
  assert.equal(ledger.list().length, 0);
});

// ---------------------------------------------------------------------------
// Persistence (atomic JSON; corrupt tolerance)
// ---------------------------------------------------------------------------

test("persistence round-trip: records survive reopen, undo/clear persist too", async () => {
  await withTempDir(async (dir) => {
    const storePath = path.join(dir, "nested", "undo.json");
    const l1 = new UndoLedger({ storePath });
    assert.deepEqual(l1.warnings, []);
    const e1 = l1.record({
      tool: "set_properties",
      clientKey: "c1",
      placeId: 123,
      targetPath: "Workspace.Part",
      action: "set_properties",
      before: { Name: "Old" },
      after: { Name: "New" },
    });
    const e2 = l1.record({
      tool: "create_instance",
      targetPath: "Workspace.New",
      action: "create",
      createdClass: "Part",
    });

    // store file exists with the documented envelope; no temp files left behind
    const raw = JSON.parse(await readFile(storePath, "utf8")) as { version: number; entries: UndoEntry[] };
    assert.equal(raw.version, 1);
    assert.equal(raw.entries.length, 2);
    assert.equal(raw.entries[0]!.id, e1.id);
    const files = await readdir(path.dirname(storePath));
    assert.deepEqual(files, ["undo.json"], `unexpected leftover temp files: ${files.join(", ")}`);

    // reopen: identical entries, newest-first list
    const l2 = new UndoLedger({ storePath });
    assert.deepEqual(l2.warnings, []);
    const listed = l2.list();
    assert.equal(listed.length, 2);
    assert.equal(listed[0]!.id, e2.id);
    assert.equal(listed[1]!.id, e1.id);
    assert.deepEqual(listed[1]!.before, { Name: "Old" });
    assert.equal(listed[1]!.placeId, 123);
    assert.equal(listed[1]!.clientKey, "c1");

    // undo in l2 persists the pop
    const spec: UndoSpec | null = l2.undoLast();
    assert.deepEqual(spec, { action: "destroy", targetPath: "Workspace.New" });
    const l3 = new UndoLedger({ storePath });
    assert.deepEqual(l3.list().map((e) => e.id), [e1.id]);

    // clear persists the empty ledger
    l3.clear();
    assert.deepEqual(l3.list(), []);
    const l4 = new UndoLedger({ storePath });
    assert.deepEqual(l4.warnings, []);
    assert.deepEqual(l4.list(), []);
  });
});

test("persistence: capacity is re-applied on load; corrupt store starts empty with a warning", async () => {
  await withTempDir(async (dir) => {
    const storePath = path.join(dir, "undo.json");

    // capacity on load keeps the newest entries
    const l1 = new UndoLedger({ storePath });
    for (let i = 1; i <= 4; i++) l1.record({ tool: "t", targetPath: `W.P${i}`, action: "create" });
    const l2 = new UndoLedger({ storePath, capacity: 2 });
    assert.deepEqual(l2.list().map((e) => e.targetPath), ["W.P4", "W.P3"]);

    // corrupt JSON -> empty ledger + warning, still usable
    await writeFile(storePath, "{ not valid json", "utf8");
    const l3 = new UndoLedger({ storePath });
    assert.deepEqual(l3.list(), []);
    assert.ok(l3.warnings.some((w) => /corrupt/.test(w)), l3.warnings.join("; "));
    assert.doesNotThrow(() => l3.record({ tool: "t", targetPath: "W.After", action: "create" }));
    assert.equal(l3.list().length, 1);
    // the new record rewrote a valid store
    const l4 = new UndoLedger({ storePath });
    assert.deepEqual(l4.warnings, []);
    assert.deepEqual(l4.list().map((e) => e.targetPath), ["W.After"]);

    // wrong shape -> empty + warning
    await writeFile(storePath, JSON.stringify({ version: 1, entries: "nope" }), "utf8");
    const l5 = new UndoLedger({ storePath });
    assert.deepEqual(l5.list(), []);
    assert.ok(l5.warnings.some((w) => /corrupt/.test(w)), l5.warnings.join("; "));

    // individually invalid entries are skipped with a warning; valid ones kept
    await writeFile(storePath, JSON.stringify({
      version: 1,
      entries: [
        { id: "u1", ts: 1, tool: "t", targetPath: "W.Keep", action: "create" },
        { id: "", ts: 2, tool: "t", targetPath: "W.Bad", action: "create" },
        { id: "u3", ts: 3, tool: "t", targetPath: "W.BadAction", action: "explode" },
        "garbage",
      ],
    }), "utf8");
    const l6 = new UndoLedger({ storePath });
    assert.deepEqual(l6.list().map((e) => e.targetPath), ["W.Keep"]);
    assert.ok(l6.warnings.some((w) => /skipped 3 invalid stored entries/.test(w)), l6.warnings.join("; "));
  });
});

test("persistence is best-effort: unwritable storePath records a warning instead of throwing", async () => {
  await withTempDir(async (dir) => {
    // Make a directory at the storePath so rename-over fails deterministically.
    const storePath = path.join(dir, "store-is-a-dir");
    await import("node:fs/promises").then((m) => m.mkdir(storePath, { recursive: true }));
    const ledger = new UndoLedger({ storePath });
    assert.doesNotThrow(() => ledger.record({ tool: "t", targetPath: "W.P", action: "create" }));
    assert.equal(ledger.list().length, 1, "in-memory ledger still works");
    assert.ok(ledger.warnings.length > 0);
  });
});

test("ledger never executes anything: undoLast is a pure spec computation", () => {
  const ledger = new UndoLedger();
  ledger.record({ tool: "set_properties", targetPath: "W.P", action: "set_properties", before: { Value: 1 } });
  ledger.record({ tool: "create_instance", targetPath: "W.N", action: "create", createdClass: "Folder" });
  // two undos just consume entries and return specs; nothing else happens
  const n = ledger.undoLast();
  const s = ledger.undoLast();
  assert.deepEqual(n, { action: "destroy", targetPath: "W.N" });
  assert.deepEqual(s, { action: "set_properties", targetPath: "W.P", properties: { Value: 1 } });
  assert.equal(ledger.undoLast(), null);
});
