// Epic2 liveness probes (Audit B frozen contract): the 8 report-only,
// deepOnly, behavioral probes appended after probe.hooks_liveness in
// src/probe/probes.ts. Pins ids/tiers/gates/timeouts/trailing order, the
// exact absent-API detail ("skipped_no_api" only, which the runner maps to
// skipped), per-probe detail keys/scope suffixes, a static forbidden-call
// scan of the new snippet text, and report-only status (no
// TOOL_REQUIREMENTS reference).
// Run: node --experimental-strip-types --test test/epic2-probes.test.ts
// (imports src directly, so no build is needed; interpretProbeResult and
// TOOL_REQUIREMENTS come from dist, whose logic these pins do not change.
// Erasable TS only for strip-types.)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PROBES, PRESENCE_PROBES, BEHAVIORAL_PROBES } from "../src/probe/probes.ts";
import { interpretProbeResult } from "../dist/probe/runner.js";
import { TOOL_REQUIREMENTS } from "../dist/probe/requirements.js";

interface Epic2Spec {
  name: string;
  timeoutMs: number;
  gates: string[];
  needles: string[];
}

const EPIC2_SPECS: Epic2Spec[] = [
  {
    name: "probe.getconnections_liveness",
    timeoutMs: 1000,
    gates: ["getconnections"],
    needles: [
      'Instance.new("BindableEvent")',
      "ev.Event:Connect(handler)",
      "c.Function",
      ":Disconnect()",
      ":Destroy()",
      "ownSignal=",
      "count=",
      "hasFunction=",
      "disconnected=",
      "destroyed=",
      "__game-signal enumeration not probed",
    ],
  },
  {
    name: "probe.upvalues_liveness",
    timeoutMs: 500,
    gates: ["getupvalues", "debug.getupvalues"],
    needles: [
      "424242",
      "local function target() return sentinel end",
      '"global"',
      '"debug"',
      "foundSentinel=",
      "count=",
      "__game-closure inspection not probed",
    ],
  },
  {
    name: "probe.debug_getinfo_liveness",
    timeoutMs: 500,
    gates: ["debug.getinfo", "getinfo"],
    needles: ["getinfo", "via=", "shapeOk=", "nparams=", 'info.what == "Lua"'],
  },
  {
    name: "probe.debug_getconstants_liveness",
    timeoutMs: 500,
    gates: ["debug.getconstants", "debug.getconstant"],
    needles: ["probe-const-xyz", "424242", "foundConst=", "count=", "getconstant"],
  },
  {
    name: "probe.debug_getprotos_liveness",
    timeoutMs: 500,
    gates: ["debug.getprotos"],
    needles: ["getprotos", "protoCount=", "allFns=", "local function inner()"],
  },
  {
    name: "probe.drawing_liveness",
    timeoutMs: 1000,
    gates: ["Drawing.new", "isrenderobj"],
    needles: [
      '"Square"',
      "isrenderobj",
      "propsOk=",
      "visibleCycle=",
      "isrenderObj=",
      "removed=",
      ":Remove()",
      ":Destroy()",
      "__on-screen render not probed",
    ],
  },
  {
    name: "probe.decompile_fixture_liveness",
    timeoutMs: 2500,
    gates: ["decompile"],
    needles: [
      "string.dump",
      '"fixture"',
      '"fixture_dump"',
      "instance_only_rejected",
      "srcLen=",
      "hasFunction=",
      "__real-script structuring not probed",
    ],
  },
  {
    name: "probe.getscriptbytecode_liveness",
    timeoutMs: 2500,
    gates: ["getscriptbytecode"],
    needles: [
      'Instance.new("LocalScript")',
      ".Source",
      ":Destroy()",
      "first_script_readonly",
      "target=",
      "bytes=",
      "via=bytecode",
    ],
  },
];

test("Epic2 catalog: 37 total (14 presence / 23 behavioral), 8 new behavioral deepOnly probes trailing hooks_liveness in contract order", () => {
  assert.equal(PROBES.length, 37);
  assert.equal(PRESENCE_PROBES.length, 14);
  assert.equal(BEHAVIORAL_PROBES.length, 23);
  const hooksIdx = PROBES.findIndex((p) => p.name === "probe.hooks_liveness");
  assert.ok(hooksIdx >= 0, "probe.hooks_liveness present");
  assert.equal(hooksIdx, PROBES.length - 9, "hooks_liveness precedes exactly the 8 Epic2 probes");
  EPIC2_SPECS.forEach((spec, i) => {
    const p = PROBES[hooksIdx + 1 + i];
    assert.ok(p, spec.name);
    assert.equal(p.name, spec.name, `trailing order[${i}]`);
    assert.equal(p.tier, "behavioral", spec.name);
    assert.equal(p.deepOnly, true, spec.name);
    assert.deepEqual(p.gates, spec.gates, spec.name);
    assert.equal(p.timeoutMs, spec.timeoutMs, spec.name);
    assert.ok(p.code.includes(`-- probe:${spec.name}`), spec.name);
    for (const needle of spec.needles) {
      assert.ok(p.code.includes(needle), `${spec.name} snippet contains ${needle}`);
    }
  });
  assert.equal(new Set(PROBES.map((p) => p.name)).size, PROBES.length);
});

test("header documents the current probe counts", () => {
  const src = readFileSync(new URL("../src/probe/probes.ts", import.meta.url), "utf8");
  const counts = `${PROBES.length} probes (${PRESENCE_PROBES.length} presence-tier, ${BEHAVIORAL_PROBES.length} behavioral)`;
  assert.ok(src.includes(counts), `header must document: ${counts}`);
});

test("Epic2 snippets: no forbidden calls (fire/invoke at game, input senders, clipboard, getgenv, draw-cache clear, hook installs)", () => {
  // Scan is over the snippet text (ProbeDef.code) only; the shared PRELUDE
  // is runner-owned and is not part of any probe body. Patterns name the
  // calls themselves, so this file mentioning them is fine.
  const forbidden: RegExp[] = [
    /:FireServer\s*\(/,
    /:FireAllClients\s*\(/,
    /:InvokeServer\s*\(/,
    /\bfiresignal\b/,
    /\bfireclickdetector\b/,
    /\bfireproximityprompt\b/,
    /\bfiretouchinterest\b/,
    /\bkeypress\b/,
    /\bkeyrelease\b/,
    /\bkeyclick\b/,
    /\bkeytap\b/,
    /\bmouse1click\b/,
    /\bmouse1press\b/,
    /\bmouse1release\b/,
    /\bmouse2click\b/,
    /\bmousemoveabs\b/,
    /\bmousemoverel\b/,
    /\bmousescroll\b/,
    /\bsetclipboard\b/,
    /getgenv\s*\(/,
    /\bcleardrawcache\b/,
    /\bhookfunction\b/,
    /\bhookfunc\b/,
    /\bhookmetamethod\b/,
    /\bwritefile\b/,
    /:Fire\s*\(/,
  ];
  for (const spec of EPIC2_SPECS) {
    const p = PROBES.find((x) => x.name === spec.name)!;
    for (const re of forbidden) {
      assert.ok(!re.test(p.code), `${spec.name} snippet must not match ${re}`);
    }
  }
});

test("Epic2 fixture discipline: getconnections never fires, upvalues target never called, decompile fixture has no real-instance path", () => {
  const byName = new Map(PROBES.map((p) => [p.name, p]));
  const gc = byName.get("probe.getconnections_liveness")!;
  assert.ok(!gc.code.includes(":Fire("), "own signal is enumerated passively, never fired");
  assert.ok(gc.code.includes("ev.Parent == nil"), "own BindableEvent stays unparented");
  const up = byName.get("probe.upvalues_liveness")!;
  assert.ok(!up.code.includes("pcall(target"), "sentinel closure is inspected, never called");
  const dec = byName.get("probe.decompile_fixture_liveness")!;
  assert.ok(!dec.code.includes("GetDescendants"), "no real-instance walk/fallback in the fixture probe");
  assert.ok(!dec.code.includes("instance_fallback"), "no instance fallback success path");
  const drawing = byName.get("probe.drawing_liveness")!;
  assert.ok(!drawing.code.toLowerCase().includes("cleardrawcache"), "draw cache is never cleared");
  const bc = byName.get("probe.getscriptbytecode_liveness")!;
  // Own fixture is destroyed and labeled; only the fallback may read a real
  // script, and it is labeled first_script_readonly.
  assert.ok(bc.code.includes('target, bytes = "first_script_readonly"'), "fallback labelled first_script_readonly");
});

test("Epic2 absent API: snippet returns exactly detail=skipped_no_api (no suffix), which the runner maps to skipped, never pass", () => {
  for (const spec of EPIC2_SPECS) {
    const p = PROBES.find((x) => x.name === spec.name)!;
    assert.ok(
      p.code.includes('return { ok = false, detail = "skipped_no_api" }'),
      `${spec.name} absent path returns the exact skipped_no_api detail`,
    );
    assert.ok(!p.code.includes('skipped_no_api,'), `${spec.name} absent detail carries no suffix`);
    // Fake-bridge shape (probe-runner pattern): a job returning the absent
    // value must interpret as skipped, not pass and not fail.
    assert.deepEqual(
      interpretProbeResult({ ok: true, value: { ok: false, detail: "skipped_no_api" } }),
      { status: "skipped", detail: "skipped_no_api" },
      `${spec.name} absent value maps to skipped`,
    );
    // Present-but-broken (ok=false with key=value detail) maps to fail.
    assert.equal(
      interpretProbeResult({ ok: true, value: { ok: false, detail: "count=0" } }).status,
      "fail",
      `${spec.name} broken value maps to fail`,
    );
  }
});

test("Epic2 report-only: no TOOL_REQUIREMENTS entry references the 8 new probe ids", () => {
  const ids = EPIC2_SPECS.map((s) => s.name);
  for (const [tool, req] of Object.entries(TOOL_REQUIREMENTS)) {
    for (const id of ids) {
      assert.ok(!(req.probes ?? []).includes(id), `${tool} probes must not reference ${id}`);
      assert.ok(!(req.requireProbePass ?? []).includes(id), `${tool} requireProbePass must not reference ${id}`);
    }
  }
});
