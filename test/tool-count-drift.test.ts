// Tool-count drift guard: FAILS BY DESIGN when the registered tool set, the
// TOOL_REQUIREMENTS table, or smoke.test.ts's PINNED_TOOLS list drift apart.
// Adding/removing a tool must update all three in the same change:
//   1. src/tools.ts registration (what the server actually registers)
//   2. src/probe/requirements.ts TOOL_REQUIREMENTS (key === req.tool)
//   3. test/smoke.test.ts PINNED_TOOLS (+ GATED_TOOLS if gated)
// Run: npm run build && node --experimental-strip-types --test test/tool-count-drift.test.ts
// Erasable TS only (interfaces / annotations / `as`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const root: string = resolve(import.meta.dirname, "..");
const TEST_TOKEN = "tool-count-drift-token";
process.env.ROBLOX_MCP_TOKEN = TEST_TOKEN;

function freePort(): Promise<number> {
  return new Promise<number>((res, rej) => {
    const srv = createServer();
    srv.once("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      srv.close(() => res(port));
    });
  });
}

async function listToolsViaStdio(extraEnv: Record<string, string>): Promise<string[]> {
  const port: number = await freePort();
  const env: Record<string, string> = { ...(process.env as Record<string, string>), ROBLOX_MCP_PORT: String(port), ROBLOX_MCP_TOKEN: TEST_TOKEN, ...extraEnv };
  const child = spawn(process.execPath, [resolve(root, "dist/server.js")], {
    cwd: root,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    const byId = new Map<number, unknown>();
    const waiters = new Map<number, (v: unknown) => void>();
    let buf = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as { id?: number };
          if (typeof msg.id === "number") {
            byId.set(msg.id, msg);
            waiters.get(msg.id)?.(msg);
            waiters.delete(msg.id);
          }
        } catch { /* ignore non-JSON stdout noise */ }
      }
    });
    const waitFor = (id: number): Promise<unknown> =>
      Promise.resolve(byId.get(id)).then((v) => v ?? new Promise<unknown>((res) => waiters.set(id, res)));
    const send = (obj: unknown): void => { child.stdin.write(JSON.stringify(obj) + "\n"); };
    send({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "drift-guard", version: "0.1.0" } },
    });
    const initRes = (await waitFor(1)) as { result?: unknown };
    assert.ok(initRes.result, "initialize returned a result");
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const listRes = (await waitFor(2)) as { result?: { tools?: { name: string }[] } };
    return (listRes.result?.tools ?? []).map((tool) => tool.name);
  } finally {
    child.kill();
    await new Promise<void>((res) => {
      const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } res(); }, 3000);
      child.once("exit", () => { clearTimeout(timer); res(); });
    });
  }
}

/** Extract the string literals of `const NAME: string[] = [ ... ];` from smoke.test.ts source. */
function extractPinnedList(source: string, name: string): string[] {
  const start = source.indexOf(`const ${name}`);
  assert.ok(start >= 0, `smoke source must declare ${name}`);
  const open = source.indexOf("[", start);
  const close = source.indexOf("];", open);
  assert.ok(open >= 0 && close > open, `${name} block must be a closed array literal`);
  const block = source.slice(open, close);
  return [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
}

function assertSameSet(label: string, a: string[], b: string[]): void {
  assert.deepEqual([...a].sort(), [...b].sort(), label);
}

test("drift guard: registered == TOOL_REQUIREMENTS == smoke PINNED, startup == evaluateTool-derived", { timeout: 60000 }, async () => {
  const mod = (await import("../dist/probe/requirements.js")) as {
    TOOL_REQUIREMENTS: Record<string, { tool: string }>;
    evaluateTool: (req: never, ctx: { platform: string; clientPresent: boolean }) => { enabled: boolean };
  };
  const reqEntries = Object.entries(mod.TOOL_REQUIREMENTS);
  const reqKeys = reqEntries.map(([k]) => k);
  const reqTools = reqEntries.map(([, r]) => r.tool);

  // (internal) every requirements key matches its req.tool, no duplicates either side.
  assertSameSet("TOOL_REQUIREMENTS keys must equal req.tool values", reqKeys, reqTools);
  assert.equal(new Set(reqKeys).size, reqKeys.length, "TOOL_REQUIREMENTS keys must be unique");
  assert.equal(new Set(reqTools).size, reqTools.length, "req.tool values must be unique");

  // (b) smoke PINNED_TOOLS, parsed from source so this guard also catches pin drift.
  const smokeSource = await readFile(resolve(root, "test/smoke.test.ts"), "utf8");
  const pinned = extractPinnedList(smokeSource, "PINNED_TOOLS");
  assert.equal(new Set(pinned).size, pinned.length, "smoke PINNED_TOOLS must be unique");
  assertSameSet(
    `smoke PINNED_TOOLS (${pinned.length}) drifted from TOOL_REQUIREMENTS (${reqKeys.length}); ` +
      `only-in-PINNED=${pinned.filter((n) => !reqKeys.includes(n)).join(",")} only-in-REQUIREMENTS=${reqKeys.filter((n) => !pinned.includes(n)).join(",")}`,
    pinned, reqKeys,
  );

  // (a) full registered set with dynamic tools off.
  const registered: string[] = await listToolsViaStdio({ ROBLOX_MCP_DYNAMIC_TOOLS: "0" });
  assert.equal(new Set(registered).size, registered.length, "registered tools must be unique");
  assertSameSet(
    `registered tools (${registered.length}) drifted from TOOL_REQUIREMENTS (${reqKeys.length}); ` +
      `registered-without-requirement=${registered.filter((n) => !reqKeys.includes(n)).join(",")} ` +
      `requirement-without-registration=${reqKeys.filter((n) => !registered.includes(n)).join(",")}`,
    registered, reqKeys,
  );

  // (c) startup (dynamic, no client) set derived via evaluateTool.
  const reqs = Object.values(mod.TOOL_REQUIREMENTS);
  const expectedStartup: string[] = reqs
    .filter((req) => mod.evaluateTool(req as never, { platform: process.platform, clientPresent: false }).enabled)
    .map((req) => req.tool);
  const startup: string[] = await listToolsViaStdio({});
  assertSameSet(
    `startup tools (${startup.length}) drifted from evaluateTool-derived set (${expectedStartup.length})`,
    startup, expectedStartup,
  );

  // Cross-check smoke's GATED_TOOLS == requirements-derived gated complement.
  const gated = extractPinnedList(smokeSource, "GATED_TOOLS");
  const derivedGated = reqs.map((r) => r.tool).filter((name) => !expectedStartup.includes(name));
  assertSameSet("smoke GATED_TOOLS drifted from the requirements-derived gated complement", gated, derivedGated);
});
