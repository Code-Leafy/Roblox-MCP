// Static sanity guard for scripts/live-verify.mjs Round-4 checks (r1-r6) and
// docs/bughunt-report.md, so future edits cannot silently drop the bughunt
// live re-verify checks or the bug report.
// Run: node --experimental-strip-types --test test/live-verify-static.test.ts
// Erasable TS only (type annotations / `as`) so Node's strip-types runs it.
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const root: string = resolve(import.meta.dirname, "..");
// scripts/live-verify.mjs + docs/bughunt-report.md are maintainer-only files
// (git-ignored in public checkouts); skip this guard cleanly when absent.
const liveVerifyPresent: boolean =
  existsSync(resolve(root, "scripts", "live-verify.mjs")) && existsSync(resolve(root, "docs", "bughunt-report.md"));
const script: string = liveVerifyPresent ? readFileSync(resolve(root, "scripts", "live-verify.mjs"), "utf8") : "";
const reportPath: string = resolve(root, "docs", "bughunt-report.md");

const test = (name: string, fn: () => void): void => {
  nodeTest(name, liveVerifyPresent ? {} : { skip: "maintainer-only live-verify files not in this checkout" }, fn);
};

test("live-verify: Round-4 check names r1-r6 are present", () => {
  for (const name of [
    "r1_drawing_tagged_props",
    "r2_status_pill_cleanup",
    "r3_tree_cache_hit",
    "r4_shadow_seq_continuity",
    "r5_durability_restore",
    "r6_schema_after_traffic_retained",
  ]) {
    assert.ok(script.includes(`check("${name}"`), `check("${name}", ...) present`);
    assert.ok(script.includes(name), `${name} also in header/no-client-skip lists`);
  }
});

test("live-verify: r1 asserts per-prop tagged Vector3/Color3 ok (not scalars-only)", () => {
  assert.ok(script.includes('{ __type: "Vector3", x: 120, y: 80, z: 0 }'), "tagged Vector3 To present");
  assert.ok(script.includes('{ __type: "Color3", r: 1, g: 0, b: 0 }'), "tagged Color3 present");
  assert.ok(script.includes("allOk"), "per-prop allOk assertion present");
});

test("live-verify: r2 counts RobloxMCPStatus guis and hides the pill in finally cleanup", () => {
  assert.ok(script.includes("RobloxMCPStatus"), "pill gui name counted");
  assert.ok(script.includes("status_pill_hide"), "finally hides pill if still shown");
  assert.ok(script.includes("drawing_tagged_remove"), "finally removes r1 drawing if left");
});

test("live-verify: r3 asserts the tools.ts cache marker field; r5 asserts durability shape", () => {
  assert.ok(script.includes('d2.cache === "hit"'), 'asserts top-level cache === "hit"');
  assert.ok(script.includes("executor_status.durability"), "durability surface asserted");
  assert.ok(script.includes('"savedAt" in dur'), "savedAt field asserted");
});

test("live-verify: cleanup always runs in finally and final JSON/exit codes preserved", () => {
  assert.ok(script.includes("} finally {"), "outer finally cleanup present");
  assert.ok(script.includes("remote_shadow_stop"), "shadow stop in cleanup paths");
  assert.ok(script.includes("child stopped(SIGTERM)") || script.includes("childNote"), "spawned child stopped in cleanup");
  assert.ok(script.includes("LIVE-VERIFY RESULT JSON"), "final JSON block present");
});

test("bughunt-report: exists with bug entries BUG-L/H/B/P/S/F and deadline mention", () => {
  assert.ok(existsSync(reportPath), "docs/bughunt-report.md exists");
  const report: string = readFileSync(reportPath, "utf8");
  const ids: RegExpMatchArray | null = report.match(/BUG-[LHBS PF]\d/g);
  const count: number = ids ? ids.length : 0;
  assert.ok(count >= 28, `at least 28 BUG- entry ids (found ${count})`);
  for (const id of ["BUG-L1", "BUG-L8", "BUG-H1", "BUG-H8", "BUG-B4", "BUG-P1", "BUG-S6", "BUG-F6"]) {
    assert.ok(report.includes(id), `${id} present`);
  }
  assert.ok(report.includes("deadline"), 'report mentions "deadline" (job deadline hang, BUG-B4)');
  assert.ok(report.includes("DEFERRED"), "deferred live items stated honestly");
});
