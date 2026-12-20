// Tests for the polyfill availability catalog (src/host/polyfillCatalog.ts).
// Run: npm run build && node --experimental-strip-types --test test/polyfill-catalog.test.ts
// Note: imports ../dist/... per repo pattern, so `npm run build` must have
// emitted dist/host/polyfillCatalog.js first (or run the src import variant
// with --experimental-strip-types if dist is stale from other WIP).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  POLYFILL_CATALOG,
  polyfillFor,
  availabilityFor,
  coverageSummary,
} from "../dist/host/polyfillCatalog.js";
import { resolveCapabilities } from "../dist/capabilities.js";

const unc = JSON.parse(readFileSync(new URL("./fixtures/unc-proof.json", import.meta.url), "utf8")) as {
  items: { name: string; tier: string }[];
};

test("catalog covers all 121 unc-proof names with matching tiers (+ getclipboard parity = 122)", () => {
  assert.equal(unc.items.length, 121);
  assert.equal(POLYFILL_CATALOG.length, 122);
  const byName = new Map(POLYFILL_CATALOG.map((e) => [e.name, e]));
  assert.equal(byName.size, 122, "no duplicate catalog names");
  for (const item of unc.items) {
    const e = byName.get(item.name);
    assert.ok(e, `catalog missing ${item.name}`);
    assert.equal(e.tier, item.tier, `tier mismatch for ${item.name}`);
  }
  // getclipboard is the read-side parity entry for the bridge /clipboard route.
  assert.equal(byName.get("getclipboard")?.tier, "B");
  const tiers: Record<string, number> = {};
  for (const e of POLYFILL_CATALOG) tiers[e.tier] = (tiers[e.tier] ?? 0) + 1;
  assert.deepEqual(tiers, { A: 26, B: 20, C: 15, D: 61 });
});

test("deterministic ordering (sorted by name, stable across calls)", () => {
  const names = POLYFILL_CATALOG.map((e) => e.name);
  const sorted = [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  assert.deepEqual(names, sorted);
  assert.deepEqual(POLYFILL_CATALOG.map((e) => e.name), names);
});

test("tier/status consistency: D never available; gated D hooks carry native-hook-required", () => {
  for (const e of POLYFILL_CATALOG) {
    if (e.tier === "D") assert.notEqual(e.status, "available", `${e.name} is tier D`);
    if (e.status === "available") assert.ok(e.via, `${e.name} available must name a via`);
  }
  assert.equal(polyfillFor("hookmetamethod")?.status, "gated");
  assert.equal(polyfillFor("hookmetamethod")?.reason, "native-hook-required");
  assert.equal(polyfillFor("hookfunction")?.reason, "native-hook-required");
  assert.equal(polyfillFor("getgc")?.status, "impossible");
});

test("A/C availability matches the pack: crypt.encrypt/decrypt gated-not-in-pack, rest available", () => {
  for (const name of ["crypt.encrypt", "crypt.decrypt"]) {
    const e = polyfillFor(name);
    assert.equal(e?.status, "gated", name);
    assert.match(e?.reason ?? "", /not in pack/);
  }
  for (const name of ["getgenv", "base64encode", "crypt.hash", "crypt.generatekey", "getscripts", "isrbxactive", "mouse1click", "Drawing", "WebSocket"]) {
    assert.equal(polyfillFor(name)?.status, "available", name);
  }
  // Pack records Drawing.new as an erroring stub only -> never available.
  assert.notEqual(polyfillFor("Drawing.new")?.status, "available");
});

test("B availability matches host handlers: proxy + VFS available, others gated with routes", () => {
  assert.equal(polyfillFor("request")?.status, "available");
  assert.equal(polyfillFor("request")?.via, "bridge-proxy");
  assert.equal(polyfillFor("request")?.route, "/proxy/http");
  assert.equal(polyfillFor("syn.request")?.status, "available");
  for (const name of ["readfile", "writefile", "appendfile", "isfile", "isfolder", "listfiles", "makefolder", "delfile", "delfolder"]) {
    const e = polyfillFor(name);
    assert.equal(e?.status, "available", name);
    assert.equal(e?.via, "bridge-vfs", name);
    assert.equal(e?.route, "/fs/*", name);
  }
  for (const name of ["getcustomasset", "loadfile", "dofile", "WebSocket.connect", "messagebox", "queue_on_teleport"]) {
    assert.equal(polyfillFor(name)?.status, "gated", name);
  }
  // Clipboard flipped to available via the bridge /clipboard route.
  for (const name of ["setclipboard", "getclipboard", "setrbxclipboard"]) {
    assert.equal(polyfillFor(name)?.status, "available", name);
    assert.equal(polyfillFor(name)?.via, "bridge-clipboard", name);
    assert.equal(polyfillFor(name)?.route, "/clipboard", name);
  }
});

test("polyfillFor alias cases", () => {
  assert.equal(polyfillFor("syn.request")?.name, "request");
  assert.equal(polyfillFor("http_request")?.name, "request");
  assert.equal(polyfillFor("http.request")?.name, "request");
  assert.equal(polyfillFor("crypt.base64encode")?.name, "base64encode");
  assert.equal(polyfillFor("crypt.base64decode")?.name, "base64decode");
  assert.equal(polyfillFor("getexecutorname")?.name, "identifyexecutor");
  assert.equal(polyfillFor("isgameactive")?.name, "isrbxactive");
  assert.equal(polyfillFor("GETGENV")?.name, "getgenv", "case-insensitive");
  assert.equal(polyfillFor("definitely_not_an_api"), undefined);
  assert.equal(polyfillFor(""), undefined);
});

test("availabilityFor with a Solara-like present map", () => {
  // Solara-like: request present, hooks missing, base64 missing-but-polyfilled.
  const present: Record<string, string> = {
    request: "function",
    getgenv: "function",
    "crypt.base64encode": "nil", // absent -> polyfill fallback below
    hookmetamethod: "nil",
    hookfunction: "undefined",
    readfile: "nil",
  };
  const rows = availabilityFor(present);
  assert.equal(rows.length, 122);
  const byName = new Map(rows.map((r) => [r.name, r.status]));
  assert.equal(byName.get("request"), "native");
  assert.equal(byName.get("hookmetamethod"), "gated");
  assert.equal(byName.get("hookfunction"), "gated");
  assert.equal(byName.get("base64encode"), "polyfill");
  assert.equal(byName.get("readfile"), "bridge", "VFS-backed B item falls back to bridge");
  assert.equal(byName.get("setclipboard"), "bridge", "clipboard B item falls back to bridge /clipboard route");
  assert.equal(byName.get("getclipboard"), "bridge", "clipboard parity entry falls back to bridge /clipboard route");
  assert.equal(byName.get("getgc"), "impossible");
  // Alias presence counts for the canonical entry.
  assert.equal(new Map(availabilityFor({ "syn.request": "function" }).map((r) => [r.name, r.status])).get("request"), "native");
});

test("coverageSummary math (with and without a report)", () => {
  const bare = coverageSummary();
  assert.equal(bare.total, 122);
  assert.equal(bare.native, 0);
  assert.equal(bare.native + bare.polyfill + bare.bridge + bare.gated + bare.impossible, bare.total);
  assert.ok(bare.polyfill > 0 && bare.bridge > 0 && bare.gated > 0 && bare.impossible > 0);

  const withReport = coverageSummary({ request: "function", getgenv: "function" });
  assert.equal(withReport.total, 122);
  assert.equal(withReport.native, 2);
  assert.equal(
    withReport.native + withReport.polyfill + withReport.bridge + withReport.gated + withReport.impossible,
    withReport.total,
  );
  // Cross-check against availabilityFor counts.
  const rows = availabilityFor({ request: "function", getgenv: "function" });
  for (const k of ["native", "polyfill", "bridge", "gated", "impossible"] as const) {
    assert.equal(withReport[k], rows.filter((r) => r.status === k).length, k);
  }
});

// A-L2 scan honesty (Tier-A: 137 present was the loader+polyfill
// environment, not 137 native Frost APIs; presence != behaviour).
// availabilityFor's legacy "native" label means present-in-scan only: a
// name->typeof map carries no provenance, so a polyfillable name in a
// post-polyfill rescan reports identically to an executor-native one.
// resolveCapabilities must therefore (a) say so in its summary and
// (b) flag ambiguous hits via polyfillAvailable (catalog-available),
// while tier-D names (no polyfill exists) stay unflagged.
test("A-L2: scan presence is not native proof (summary caveat + polyfillAvailable ambiguity flag)", () => {
  const resolution = resolveCapabilities({
    executor: "fake",
    scannedAt: "2026-12-19T00:00:00Z",
    present: { getgenv: "function", decompile: "function" },
  });
  assert.match(resolution.summary, /scan-presence only.*loader\+polyfill environment.*not proof of native/);
  assert.equal(resolution.resolved.getgenv?.status, "present");
  assert.equal(resolution.resolved.getgenv?.polyfillAvailable, true, "tier-A available: hit could be polyfill-provided");
  assert.equal(resolution.resolved.decompile?.status, "present");
  assert.equal(resolution.resolved.decompile?.polyfillAvailable, false, "tier-D impossible: no catalog polyfill exists");
  assert.equal(resolution.resolved.getgenv?.polyfillAvailable, true);
  // Missing entries never claim polyfill availability.
  const missing = resolveCapabilities({ executor: "fake", scannedAt: "", present: {} });
  assert.equal(missing.resolved.getgenv?.status, "missing");
  assert.equal(missing.resolved.getgenv?.polyfillAvailable, false);
  // Catalog side of the same verdict: present-in-scan rows keep the
  // legacy "native" status, and a polyfillable name is exactly the
  // ambiguous case (present could mean native OR polyfill-installed).
  const rows = new Map(availabilityFor({ base64encode: "function" }).map((r) => [r.name, r.status]));
  assert.equal(rows.get("base64encode"), "native");
  assert.equal(polyfillFor("base64encode")?.status, "available");
});
