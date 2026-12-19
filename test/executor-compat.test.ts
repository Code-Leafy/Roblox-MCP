// Tests for src/host/executorCompat.ts (generated from the deep-executors dataset, vendored at test/fixtures/deep-executors.json).
// Run: npm run build && node --experimental-strip-types --test test/executor-compat.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  EXECUTOR_COMPAT_DATA,
  listExecutors,
  compatFor,
  executorsWithCapability,
  compatSummary,
} from "../src/host/executorCompat.ts";

interface ResearchFile { executors: Array<{ name: string; status?: string }> }

function researchNames(): string[] {
  const raw = readFileSync(new URL("./fixtures/deep-executors.json", import.meta.url), "utf8");
  const parsed = JSON.parse(raw) as ResearchFile;
  return parsed.executors.map((e) => e.name);
}

test("count == 47 and names match fixtures/deep-executors.json exactly", () => {
  const expected = researchNames();
  assert.equal(expected.length, 47);
  assert.equal(EXECUTOR_COMPAT_DATA.length, 47);
  assert.equal(listExecutors().length, 47);
  const byLower = (a: string, b: string) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0);
  assert.deepEqual(
    EXECUTOR_COMPAT_DATA.map((e) => e.name).sort(byLower),
    [...expected].sort(byLower),
  );
  // Deterministic sorted order (case-insensitive by name).
  assert.deepEqual(EXECUTOR_COMPAT_DATA.map((e) => e.name), [...EXECUTOR_COMPAT_DATA.map((e) => e.name)].sort(byLower));
});

test("compatFor lookup is case-insensitive (Solara / Wave)", () => {
  const solara = compatFor("solara");
  assert.ok(solara, "solara must exist");
  assert.equal(solara!.name, "Solara");
  assert.equal(solara!.status, "active");
  assert.equal(solara!.uncScore, 66);
  assert.equal(solara!.suncScore, 59);

  const wave = compatFor("  WAVE  ");
  assert.ok(wave, "Wave must exist");
  assert.equal(wave!.name, "Wave");
  assert.equal(wave!.uncScore, 99);
  assert.equal(wave!.suncScore, 100);

  assert.equal(compatFor("no-such-executor"), undefined);
  assert.equal(compatFor(""), undefined);
  // Returned copies must not mutate the source data.
  wave!.uniqueFeatures.push("mutated");
  assert.ok(!compatFor("Wave")!.uniqueFeatures.includes("mutated"));
});

test("executorsWithCapability searches uniqueFeatures+apiGroups (Drawing non-empty)", () => {
  const drawing = executorsWithCapability("Drawing");
  assert.ok(drawing.length > 0, "expected at least one Drawing-capable executor");
  assert.ok(drawing.some((e) => e.name === "Wave"), "Wave advertises Drawing");
  assert.ok(drawing.some((e) => e.name === "Delta"), "Delta advertises Drawing");
  // Case-insensitive + substring semantics.
  assert.deepEqual(
    executorsWithCapability("drawing").map((e) => e.name),
    drawing.map((e) => e.name),
  );
  assert.deepEqual(executorsWithCapability(""), []);
  assert.deepEqual(executorsWithCapability("zzz-no-such-capability-zzz"), []);
});

test("compatSummary counts by status and totals 47", () => {
  const summary = compatSummary();
  assert.equal(summary.total, 47);
  const summed = Object.values(summary.byStatus).reduce((a, b) => a + b, 0);
  assert.equal(summed, 47);
  // Cross-check against listExecutors() status distribution.
  const manual: Record<string, number> = {};
  for (const e of listExecutors()) {
    const k = e.status ?? "unknown-status";
    manual[k] = (manual[k] ?? 0) + 1;
  }
  assert.deepEqual(summary.byStatus, manual);
  assert.ok((summary.byStatus.active ?? 0) > 0, "expected some active executors");
});
