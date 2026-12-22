// Guards the wire-protocol contract across the TypeScript bridge and the
// in-executor Luau loader: both sides are versioned in lockstep, so a bump on
// one side without the other must fail here instead of surfacing as a live
// warn-only mismatch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BRIDGE_PROTOCOL_VERSION } from "../dist/bridge.js";

const root = join(import.meta.dirname, "..");

test("bridge and loader declare the same wire protocol version", () => {
  const loader = readFileSync(join(root, "roblox", "loader.lua"), "utf8");
  const match = /^local PROTOCOL_VERSION\s*=\s*"([^"]+)"/m.exec(loader);
  assert.ok(match, "roblox/loader.lua must declare `local PROTOCOL_VERSION = \"...\"`");
  assert.equal(match[1], BRIDGE_PROTOCOL_VERSION, "bump BRIDGE_PROTOCOL_VERSION (src/bridge.ts) and PROTOCOL_VERSION (roblox/loader.lua) together");
});

test("bridge protocol version is a positive integer string", () => {
  assert.match(BRIDGE_PROTOCOL_VERSION, /^[1-9]\d*$/);
});
