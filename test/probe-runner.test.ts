// ProbeRunner tests: fake bridge submitJob recording execute payloads.
// Covers presence pass shaping, deep gating, cache hits, scanVersion
// invalidation, timeout->fail, concurrent coalescing, malformed results.
// Run: npm run build && node --experimental-strip-types --test test/probe-runner.test.ts
// Erasable TS only (interfaces / type annotations / `as`) for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PROBES, PRESENCE_PROBES, BEHAVIORAL_PROBES, scoreDecompiledSource } from "../dist/probe/probes.js";
import { ProbeRunner, interpretProbeResult, type ProbeReport } from "../dist/probe/runner.js";
import { TOOL_REQUIREMENTS } from "../dist/probe/requirements.js";

interface JobResultLike { ok: boolean; value?: unknown; error?: string; logs?: unknown }
interface Call { kind: string; payload: { code?: string }; opts?: { clientKey?: string; timeoutMs?: number } }
type Handler = (code: string, callIndex: number) => Promise<JobResultLike>;

class FakeBridge {
  calls: Call[] = [];
  handler: Handler;
  constructor(handler?: Handler) {
    this.handler = handler ?? (async () => ({ ok: true, value: { ok: true, detail: "ok" } }));
  }
  async submitJob(kind: string, payload?: unknown, opts?: number | { clientKey?: string; timeoutMs?: number }): Promise<JobResultLike> {
    const call: Call = {
      kind,
      payload: (payload ?? {}) as { code?: string },
      opts: typeof opts === "object" && opts !== null ? opts : undefined,
    };
    this.calls.push(call);
    return this.handler(call.payload.code ?? "", this.calls.length - 1);
  }
  probeNameAt(index: number): string {
    const code = this.calls[index]?.payload.code ?? "";
    const m = /-- probe:(\S+)/.exec(code);
    return m ? m[1]! : "";
  }
}

function sleep(ms: number): Promise<void> { return new Promise<void>((r) => setTimeout(r, ms)); }

test("catalog: 37 probes (20 original + 7 fix18 + decompile_quality + hooks_liveness + 8 Epic2 liveness), 14 presence / 23 behavioral, deepOnly on decompile_quality + decompile + Drawing + screenshot + hooks_liveness + 8 Epic2", () => {
  // Exact counts from the PROBES export (dynamic import above).
  assert.equal(PROBES.length, 37);
  assert.equal(PRESENCE_PROBES.length, 14);
  assert.equal(BEHAVIORAL_PROBES.length, 23);
  assert.equal(PROBES.length, PRESENCE_PROBES.length + BEHAVIORAL_PROBES.length);
  const deepOnly = PROBES.filter((p) => p.deepOnly).map((p) => p.name).sort();
  assert.deepEqual(deepOnly, ["probe.debug_getconstants_liveness", "probe.debug_getinfo_liveness", "probe.debug_getprotos_liveness", "probe.decompile_first_script", "probe.decompile_fixture_liveness", "probe.decompile_quality", "probe.drawing_liveness", "probe.drawing_new_temp", "probe.getconnections_liveness", "probe.getscriptbytecode_liveness", "probe.hooks_liveness", "probe.screenshot_capture", "probe.upvalues_liveness"]);
  // hooks_liveness is followed by the 8 Epic2 liveness probes, which trail
  // the catalog (getscriptbytecode_liveness last), all behavioral + deepOnly.
  const hl = PROBES.find((p) => p.name === "probe.hooks_liveness");
  assert.ok(hl, "probe.hooks_liveness present");
  assert.equal(hl!.tier, "behavioral");
  assert.equal(hl!.deepOnly, true);
  assert.equal(PROBES[PROBES.length - 9]?.name, "probe.hooks_liveness", "hooks_liveness precedes the 8 Epic2 liveness probes");
  assert.equal(PROBES[PROBES.length - 1]?.name, "probe.getscriptbytecode_liveness", "getscriptbytecode_liveness trails the catalog");
  assert.ok(hl!.code.includes("local function dummy(x)"), "dummy closure with counter");
  assert.ok(hl!.code.includes("dummyHits"), "dummy counter upvalue");
  assert.ok(hl!.code.includes("hookfunction"), "hook install");
  assert.ok(hl!.code.includes("restorefunction"), "restore path");
  assert.ok(hl!.code.includes("__namecall liveness not probed"), "honest namecall skip");
  assert.equal(new Set(PROBES.map((p) => p.name)).size, PROBES.length);
  // Spot-check fix18 probe definitions.
  const byName = new Map(PROBES.map((p) => [p.name, p]));
  for (const n of ["probe.screenshot_capture", "probe.websocket_connect_typeof", "probe.getconnections_typeof", "probe.getgc_typeof", "probe.gethui_typeof", "probe.saveinstance_typeof", "probe.telemetry_sources"]) {
    assert.ok(byName.has(n), n);
  }
  assert.equal(byName.get("probe.screenshot_capture")?.tier, "behavioral");
  assert.equal(byName.get("probe.screenshot_capture")?.deepOnly, true);
  assert.ok(byName.get("probe.screenshot_capture")?.code.includes("skipped_no_api"));
  assert.ok(byName.get("probe.screenshot_capture")?.code.includes("takescreenshot"));
  assert.equal(byName.get("probe.telemetry_sources")?.tier, "presence");
  assert.equal(byName.get("probe.getgc_typeof")?.tier, "presence");
  assert.equal(byName.get("probe.websocket_connect_typeof")?.tier, "presence");
  for (const p of PROBES) {
    assert.ok(p.code.includes(`-- probe:${p.name}`), p.name);
    assert.ok(p.gates.length > 0, p.name);
    assert.ok(p.timeoutMs > 0, p.name);
  }
  // VIM + hooks stay presence-only per research capabilityTiers.
  assert.equal(PROBES.find((p) => p.name === "probe.virtualinputmanager_service")?.tier, "presence");
  assert.equal(PROBES.find((p) => p.name === "probe.hooks_presence")?.tier, "presence");
});

test("presence pass shaping: {ok,detail} value -> pass entries with detail", async () => {
  const bridge = new FakeBridge(async () => ({ ok: true, value: { ok: true, detail: "fine" } }));
  const runner = new ProbeRunner({ bridge, bridgeUrl: "http://127.0.0.1:9999" });
  const report: ProbeReport = await runner.runForClient("client-a", "scan-1");
  assert.equal(report.clientKey, "client-a");
  assert.equal(report.scanVersion, "scan-1");
  assert.ok(!Number.isNaN(Date.parse(report.ranAt)));
  assert.equal(report.probes.length, PROBES.length);
  assert.deepEqual(report.summary, { pass: PRESENCE_PROBES.length, fail: 0, skipped: BEHAVIORAL_PROBES.length });
  for (const entry of report.probes.filter((p) => p.tier === "presence")) {
    assert.equal(entry.status, "pass", entry.name);
    assert.equal(entry.detail, "fine", entry.name);
    assert.equal(typeof entry.durationMs, "number", entry.name);
  }
  for (const entry of report.probes.filter((p) => p.tier === "behavioral")) {
    assert.equal(entry.status, "skipped", entry.name);
  }
  // Every submit targets the client as an execute job with per-probe timeout.
  assert.equal(bridge.calls.length, PRESENCE_PROBES.length);
  for (const call of bridge.calls) {
    assert.equal(call.kind, "execute");
    assert.equal(call.opts?.clientKey, "client-a");
    assert.ok((call.opts?.timeoutMs ?? 0) > 0);
    assert.ok((call.payload.code ?? "").includes("local function __isFn"));
  }
});

test("deep gating: deep:true runs behavioral incl. deepOnly; bridge URL injected JSON-escaped", async () => {
  const bridge = new FakeBridge(async () => ({ ok: true, value: { ok: true, detail: "ran" } }));
  const runner = new ProbeRunner({ bridge, bridgeUrl: "http://127.0.0.1:9999" });
  const report = await runner.runForClient("client-a", "scan-1", { deep: true });
  assert.deepEqual(report.summary, { pass: PROBES.length, fail: 0, skipped: 0 });
  assert.equal(bridge.calls.length, PROBES.length);
  const httpCall = bridge.calls.find((c) => (c.payload.code ?? "").includes("probe.http_bridge_health"));
  assert.ok(httpCall, "http probe submitted");
  assert.ok(!httpCall.payload.code!.includes("%BRIDGE_URL%"), "placeholder replaced");
  assert.ok(httpCall.payload.code!.includes("http://127.0.0.1:9999/health") || httpCall.payload.code!.includes('BRIDGE_BASE .. "/health"'));
});

test("cache hit: second run same key makes no extra submits", async () => {
  const bridge = new FakeBridge();
  const runner = new ProbeRunner({ bridge });
  const first = await runner.runForClient("client-a", "scan-1");
  const submitsAfterFirst = bridge.calls.length;
  const second = await runner.runForClient("client-a", "scan-1");
  assert.equal(bridge.calls.length, submitsAfterFirst);
  assert.deepEqual(second, first);
});

test("scanVersion bump invalidates cache; force re-runs", async () => {
  const bridge = new FakeBridge();
  const runner = new ProbeRunner({ bridge });
  await runner.runForClient("client-a", "scan-1");
  const afterFirst = bridge.calls.length;
  await runner.runForClient("client-a", "scan-2");
  assert.equal(bridge.calls.length, afterFirst * 2);
  const afterSecond = bridge.calls.length;
  await runner.runForClient("client-a", "scan-2", { force: true });
  assert.equal(bridge.calls.length, afterSecond + PRESENCE_PROBES.length);
});

test("deep upgrade preserves cached presence results, runs only behavioral", async () => {
  const bridge = new FakeBridge(async (code) =>
    code.includes("probe.getgenv")
      ? { ok: true, value: { ok: true, detail: "presence-marker" } }
      : { ok: true, value: { ok: true, detail: "behavioral-marker" } });
  const runner = new ProbeRunner({ bridge });
  const shallow = await runner.runForClient("client-a", "scan-1");
  const submitsAfterShallow = bridge.calls.length;
  const deep = await runner.runForClient("client-a", "scan-1", { deep: true });
  assert.equal(bridge.calls.length - submitsAfterShallow, BEHAVIORAL_PROBES.length);
  for (const entry of deep.probes.filter((p) => p.tier === "presence")) {
    assert.equal(entry.status, "pass");
  }
  assert.equal(deep.probes.find((p) => p.name === "probe.getgenv")?.detail, "presence-marker");
  assert.deepEqual(deep.summary, { pass: PROBES.length, fail: 0, skipped: 0 });
  assert.equal(shallow.summary.skipped, BEHAVIORAL_PROBES.length);
});

test("timeout -> fail status (never throws the run)", async () => {
  const bridge = new FakeBridge(async (code) => {
    if (code.includes("probe.getgenv")) return new Promise<JobResultLike>(() => undefined);
    return { ok: true, value: { ok: true, detail: "ok" } };
  });
  const runner = new ProbeRunner({ bridge, timeoutMs: 40 });
  const report = await runner.runForClient("client-a", "scan-1");
  const getgenv = report.probes.find((p) => p.name === "probe.getgenv");
  assert.equal(getgenv?.status, "fail");
  assert.match(getgenv?.detail ?? "", /timeout_after_40ms/);
  assert.equal(report.summary.pass, PRESENCE_PROBES.length - 1);
  assert.equal(report.summary.fail, 1);
});

test("concurrent same-key runs coalesce onto one submit set", async () => {
  const bridge = new FakeBridge(async () => {
    await sleep(15);
    return { ok: true, value: { ok: true, detail: "ok" } };
  });
  const runner = new ProbeRunner({ bridge });
  const [a, b] = await Promise.all([
    runner.runForClient("client-a", "scan-1"),
    runner.runForClient("client-a", "scan-1"),
  ]);
  assert.equal(bridge.calls.length, PRESENCE_PROBES.length);
  assert.deepEqual(a, b);
});

test("malformed / failed job results -> fail entries, run completes", async () => {
  const bridge = new FakeBridge(async (code) => {
    if (code.includes("probe.getgenv")) return { ok: true, value: null };
    if (code.includes("probe.getrenv")) return { ok: false, error: "boom" };
    if (code.includes("probe.executor_identity")) return { ok: true, value: { ok: false, detail: "nope" } };
    return { ok: true, value: { ok: true, detail: "ok" } };
  });
  const runner = new ProbeRunner({ bridge });
  const report = await runner.runForClient("client-a", "scan-1");
  assert.equal(report.probes.find((p) => p.name === "probe.getgenv")?.status, "fail");
  assert.equal(report.probes.find((p) => p.name === "probe.getrenv")?.detail, "boom");
  assert.equal(report.probes.find((p) => p.name === "probe.executor_identity")?.detail, "nope");
  assert.equal(report.summary.fail, 3);
  assert.equal(report.summary.pass, PRESENCE_PROBES.length - 3);
});

test("routing rejection (ClientRouteError-shaped) fails probes, does not throw", async () => {
  const err = Object.assign(new Error("unknown_client: nobody here"), { code: "unknown_client" });
  const bridge = new FakeBridge(async () => { throw err; });
  const runner = new ProbeRunner({ bridge });
  const report = await runner.runForClient("ghost", "scan-1");
  assert.equal(report.summary.fail, PRESENCE_PROBES.length);
  assert.match(report.probes[0]?.detail ?? "", /unknown_client/);
});

test("interpretProbeResult: skipped_no_script_instance maps to skipped", () => {
  assert.deepEqual(
    interpretProbeResult({ ok: true, value: { ok: false, detail: "skipped_no_script_instance" } }),
    { status: "skipped", detail: "skipped_no_script_instance" },
  );
  // B3/B4 false-negative fix: probe.screenshot_capture emits
  // detail="skipped_no_api" (ok=false) when no capture API exists — that
  // is absence, not a behavioural capture failure. It must map to
  // skipped like skipped_no_script_instance, not fail.
  assert.deepEqual(
    interpretProbeResult({ ok: true, value: { ok: false, detail: "skipped_no_api" } }),
    { status: "skipped", detail: "skipped_no_api" },
  );
  assert.equal(interpretProbeResult({ ok: true, value: true }).status, "pass");
  assert.equal(interpretProbeResult({ ok: true, value: "ok" }).status, "pass");
  assert.equal(interpretProbeResult({ ok: true, value: 42 }).status, "fail");
});

test("catalog: decompile_quality behavioral deepOnly, gate decompile, 250ms, loadstring_unavailable + fixture constructs", () => {
  const p = PROBES.find((x) => x.name === "probe.decompile_quality");
  assert.ok(p, "probe.decompile_quality present");
  assert.equal(p!.tier, "behavioral");
  assert.equal(p!.deepOnly, true);
  assert.deepEqual(p!.gates, ["decompile"]);
  assert.equal(p!.timeoutMs, 250);
  assert.ok(p!.code.includes("loadstring_unavailable"));
  assert.ok(p!.code.includes('type(src) == "string" and #src > 0'));
  // Fixture embeds research probeFixtureConstructs shapes + setmetatable.
  for (const needle of ["setmetatable", "string.char", "game.Workspace.Part", "getfenv", "0x7fffffff", "select('#', ...)"]) {
    assert.ok(p!.code.includes(needle), needle);
  }
});

test("scoreDecompiledSource: full-construct source scores 1.0, partial scores fraction, empty/non-string score 0 safely", () => {
  const full = [
    'local function f(a) return a + 1 end',
    "local function g(...) return select('#', ...), ... end",
    'local t = {1,2,3}',
    'local t2 = {x=1,y=2}',
    'local obj = setmetatable({v="hi"}, {__index=function(s) return s.v end})',
    'for i=1,3 do t[i]=function() return i end end',
    String.raw`local s = '\104\101\108\108\111'`,
    'local c = string.char(104,101,108,108,111)',
    'local p = game.Workspace.Part',
    'local m = math.max(1,2)',
    'local e = getfenv()',
    'e.x = 1',
    'local a, b = g(1,2)',
    'local n1 = 0/0',
    'local n2 = 1/0',
    'local n3 = -0',
    'local n4 = 2^53+1',
    'local n5 = 0x7fffffff',
    'local function tail() return f(1) end',
    'while true do if t then break else continue end end',
    'if obj then return f(1) end',
  ].join("\n");
  const fullScore = scoreDecompiledSource(full);
  assert.equal(fullScore.score, 1);
  assert.ok(Object.values(fullScore.checks).every(Boolean), JSON.stringify(fullScore.checks));
  assert.equal(fullScore.checks.metatable, true);
  assert.equal(fullScore.checks.vararg, true);

  const partial = scoreDecompiledSource('local function f() return "x" end');
  assert.equal(partial.checks.function, true);
  assert.equal(partial.checks.stringLiteral, true);
  assert.equal(partial.checks.loop, false);
  assert.equal(partial.checks.metatable, false);
  assert.ok(partial.score > 0 && partial.score < 1, String(partial.score));

  const empty = scoreDecompiledSource("");
  assert.equal(empty.score, 0);
  assert.ok(Object.values(empty.checks).every((v) => v === false));
  assert.equal(scoreDecompiledSource(123 as unknown as string).score, 0);
  assert.equal(scoreDecompiledSource(null as unknown as string).score, 0);
  assert.equal(scoreDecompiledSource(undefined as unknown as string).score, 0);
});

test("decompile_quality: fake-bridge deep pass shaping carries score detail; skipped without deep (never submitted)", async () => {
  const bridge = new FakeBridge(async (code) => {
    if (code.includes("probe.decompile_quality")) {
      return { ok: true, value: { ok: true, score: 10 / 14, checks: { function: true, loop: true }, srcLen: 999, detail: "score=0.7142857142857143,srcLen=999,passed=10/14" } };
    }
    return { ok: true, value: { ok: true, detail: "ok" } };
  });
  const runner = new ProbeRunner({ bridge });
  const shallow = await runner.runForClient("client-a", "scan-dq-1");
  const skipped = shallow.probes.find((p) => p.name === "probe.decompile_quality");
  assert.equal(skipped?.status, "skipped");
  assert.ok(!bridge.calls.some((c) => (c.payload.code ?? "").includes("probe.decompile_quality")), "not submitted without deep");

  const deep = await runner.runForClient("client-a", "scan-dq-2", { deep: true });
  const entry = deep.probes.find((p) => p.name === "probe.decompile_quality");
  assert.equal(entry?.status, "pass");
  assert.match(entry?.detail ?? "", /score=0\.714/);
  assert.match(entry?.detail ?? "", /srcLen=999/);
  assert.ok(bridge.calls.some((c) => (c.payload.code ?? "").includes("probe.decompile_quality")));
});

// B3/B4 probe-assumption validation (Tier-BC: all 6 initially-failed
// harness rows were false negatives from probe assumptions, none
// unresolved). Presence-tier probes must be typeof-only verdicts:
//  - probe.gethui_typeof previously required a successful gethui() call
//    returning non-nil, conflating presence with callability despite the
//    *_typeof name/sibling pattern. Callable stays in detail only.
//  - probe.input_wrappers_presence counted any non-nil resolved value;
//    presence means a function, like every sibling presence probe.
test("B3/B4: presence probes are typeof-verdicts (gethui callability is detail-only; input wrappers require functions)", () => {
  const gethui = PROBES.find((p) => p.name === "probe.gethui_typeof");
  assert.ok(gethui);
  assert.ok(gethui.code.includes("ok = present"), "gethui verdict is typeof presence");
  assert.ok(!gethui.code.includes("present and ok and hui"), "call success must not gate presence");
  assert.ok(gethui.code.includes("callable="), "callability still reported as detail");
  const input = PROBES.find((p) => p.name === "probe.input_wrappers_presence");
  assert.ok(input);
  assert.ok(input.code.includes("__isFn(__resolve(n))"), "input wrapper presence requires a function");
  assert.ok(!input.code.includes("__resolve(n) ~= nil"), "non-function values must not count as present");
});

// B3/B4 no-product-change verdict: Tier-BC attributed its 6 failed rows
// to harness/probe latency assumptions, and the runner already floors
// per-probe timeouts at PROBE_TIMEOUT_FLOOR_MS so Frost poll latency
// (>250ms observed) cannot starve cheap presence probes into false
// failures. A 350ms presence response must still pass with no runner cap.
test("B3/B4 verdict: timeout floor protects presence probes from poll latency (no product change)", async () => {
  const bridge = new FakeBridge(async (code) => {
    if (code.includes("probe.getgenv")) await sleep(350);
    return { ok: true, value: { ok: true, detail: "ok" } };
  });
  const runner = new ProbeRunner({ bridge });
  const report = await runner.runForClient("client-a", "scan-latency-1");
  assert.equal(report.probes.find((p) => p.name === "probe.getgenv")?.status, "pass");
});

test("probe.hooks_liveness: not submitted without deep, submitted on deep with dummy-hook snippet; report-only (no TOOL_REQUIREMENTS reference)", async () => {
  const bridge = new FakeBridge(async () => ({ ok: true, value: { ok: true, detail: "ok" } }));
  const runner = new ProbeRunner({ bridge });

  const shallow = await runner.runForClient("client-a", "scan-hl-1");
  const skipped = shallow.probes.find((p) => p.name === "probe.hooks_liveness");
  assert.equal(skipped?.tier, "behavioral");
  assert.equal(skipped?.status, "skipped", "deepOnly behavioral probe is skipped without deep");
  assert.ok(
    !bridge.calls.some((c) => (c.payload.code ?? "").includes("probe.hooks_liveness")),
    "hooks_liveness snippet is never submitted without deep",
  );

  const deep = await runner.runForClient("client-a", "scan-hl-2", { deep: true });
  assert.equal(deep.probes.find((p) => p.name === "probe.hooks_liveness")?.status, "pass");
  const call = bridge.calls.find((c) => (c.payload.code ?? "").includes("probe.hooks_liveness"));
  assert.ok(call, "deep run submits the hooks_liveness snippet");
  for (const needle of ["local function dummy(x)", "dummyHits", "hookfunction", "restorefunction", "__namecall liveness not probed"]) {
    assert.ok((call!.payload.code ?? "").includes(needle), `submitted snippet contains ${needle}`);
  }

  // Report-only by design: a dummy-hook failure must never auto-disable tools,
  // so no requirement entry may list it in probes or requireProbePass.
  for (const [tool, req] of Object.entries(TOOL_REQUIREMENTS)) {
    assert.ok(!(req.probes ?? []).includes("probe.hooks_liveness"), `${tool} probes must not reference probe.hooks_liveness`);
    assert.ok(!(req.requireProbePass ?? []).includes("probe.hooks_liveness"), `${tool} requireProbePass must not reference probe.hooks_liveness`);
  }
});
