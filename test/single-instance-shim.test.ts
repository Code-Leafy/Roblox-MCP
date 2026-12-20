// Single-instance SHIM test (real processes, piped stdio, like smoke.test.ts).
// Run: npm run build && node --experimental-strip-types --test test/single-instance-shim.test.ts
// Erasable TS only (interfaces / type annotations / `as`): no enums, no namespaces.
//
// Contract under test: when the primary serves MCP Streamable HTTP at the
// bridge's /mcp endpoint (/health carries mcpHttp:true), a SECOND
// dist/server.js spawn on the same port must NOT take over: the primary stays
// alive and answers its own stdio, while the duplicate becomes a shim whose
// tools/list mirrors the primary and whose tools/call is forwarded to the
// primary's bridge state.
//
// Needs BOTH halves landed: the bridge /mcp endpoint (src/bridge.ts) and the
// shim (src/multi/mcpShim.ts). If /health lacks mcpHttp:true the duplicate
// falls back to the legacy takeover path (by design) and this test fails at
// the "primary still answers" assertion — that failure is expected mid-flight.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { resolve } from "node:path";

const root: string = resolve(import.meta.dirname, "..");
const TEST_TOKEN: string = "shim-test-token";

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

interface RpcResponse {
  id?: number;
  result?: unknown;
  error?: { code?: number; message?: string };
}

interface ToolDef {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

interface ToolCallResult {
  content?: { type?: string; text?: string }[];
  isError?: boolean;
}

interface Pending {
  resolve: (msg: RpcResponse) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/** One spawned dist/server.js with newline-delimited JSON-RPC over stdio. */
class StdioHarness {
  readonly child: ReturnType<typeof spawn>;
  stderr: string = "";
  exitCode: number | null = null;
  private buf: string = "";
  private nextId: number = 0;
  private pending = new Map<number, Pending>();
  private exited: boolean = false;

  constructor(port: number, extraEnv: Record<string, string> = {}) {
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      ROBLOX_MCP_PORT: String(port),
      ROBLOX_MCP_TOKEN: TEST_TOKEN,
      // Dynamic wiring off -> all 140 registered tools listed on both sides.
      ROBLOX_MCP_DYNAMIC_TOOLS: "0",
      ...extraEnv,
    };
    this.child = spawn(process.execPath, [resolve(root, "dist/server.js")], {
      cwd: root,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.buf += chunk;
      let idx: number;
      while ((idx = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        let msg: RpcResponse;
        try {
          msg = JSON.parse(line) as RpcResponse;
        } catch {
          continue; // ignore non-JSON stdout noise (stdout should be protocol-only)
        }
        if (typeof msg.id === "number") {
          const p = this.pending.get(msg.id);
          if (p) {
            this.pending.delete(msg.id);
            clearTimeout(p.timer);
            p.resolve(msg);
          }
        }
      }
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderr += chunk;
    });
    const onGone = (code: number | null, signal: string | null): void => {
      this.exited = true;
      this.exitCode = code;
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error(`server process exited (code=${String(code)}, signal=${String(signal)}) while awaiting response id ${id}; stderr=${this.stderrTail()}`));
      }
      this.pending.clear();
    };
    this.child.on("exit", onGone);
    this.child.on("error", (e: Error) => {
      this.exited = true;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(e);
      }
      this.pending.clear();
    });
  }

  stderrTail(): string {
    return this.stderr.slice(-1200);
  }

  request(method: string, params: unknown, timeoutMs: number): Promise<RpcResponse> {
    const id = ++this.nextId;
    return new Promise<RpcResponse>((res, rej) => {
      if (this.exited) {
        rej(new Error(`server already exited (code=${String(this.exitCode)}) before ${method}; stderr=${this.stderrTail()}`));
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`timeout ${timeoutMs}ms waiting for ${method}; stderr=${this.stderrTail()}`));
      }, timeoutMs);
      this.pending.set(id, { resolve: res, reject: rej, timer });
      try {
        this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        rej(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    const msg: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) msg.params = params;
    this.child.stdin.write(JSON.stringify(msg) + "\n");
  }

  async initialize(timeoutMs: number = 20000): Promise<void> {
    const res = await this.request(
      "initialize",
      { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "shim-test", version: "0.1.0" } },
      timeoutMs,
    );
    assert.ok(res.result, `initialize returned no result: ${JSON.stringify(res.error ?? res)}; stderr=${this.stderrTail()}`);
    this.notify("notifications/initialized");
  }

  async listTools(timeoutMs: number = 20000): Promise<ToolDef[]> {
    const res = await this.request("tools/list", {}, timeoutMs);
    assert.ok(res.result, `tools/list returned no result: ${JSON.stringify(res.error ?? res)}; stderr=${this.stderrTail()}`);
    const tools = (res.result as { tools?: ToolDef[] }).tools;
    assert.ok(Array.isArray(tools), `tools/list result has no tools array: ${JSON.stringify(res.result)}`);
    return tools;
  }

  async callTool(name: string, args: Record<string, unknown> = {}, timeoutMs: number = 25000): Promise<ToolCallResult> {
    const res = await this.request("tools/call", { name, arguments: args }, timeoutMs);
    assert.ok(res.result, `tools/call ${name} returned JSON-RPC error: ${JSON.stringify(res.error ?? res)}; stderr=${this.stderrTail()}`);
    return res.result as ToolCallResult;
  }

  /** Resolve when the child process has exited (or after timeoutMs). */
  async waitExit(timeoutMs: number = 5000): Promise<void> {
    if (this.exited) return;
    await Promise.race([
      new Promise<void>((res) => this.child.once("exit", () => res())),
      new Promise<void>((res) => setTimeout(() => res(), timeoutMs)),
    ]);
  }

  /** Close stdin (graceful shutdown path), then escalate if still alive. */
  async close(): Promise<void> {
    if (this.exited) return;
    const gone = new Promise<void>((res) => this.child.once("exit", () => res()));
    try {
      this.child.stdin.end();
    } catch {
      /* already closed */
    }
    const clean = await Promise.race<void | boolean>([
      gone.then(() => true),
      new Promise<boolean>((res) => setTimeout(() => res(false), 2500)),
    ]);
    if (clean !== true) {
      try {
        this.child.kill("SIGKILL");
      } catch {
        /* gone */
      }
      await Promise.race([gone, new Promise<void>((res) => setTimeout(() => res(), 3000))]);
    }
  }
}

/** Parse the JSON text payload of a roblox-mcp textResult. */
function toolJson(result: ToolCallResult): Record<string, unknown> {
  const text = (result.content ?? []).find((c) => c.type === "text")?.text;
  assert.ok(typeof text === "string", `expected a text content block, got ${JSON.stringify(result)}`);
  return JSON.parse(text) as Record<string, unknown>;
}

test("duplicate spawn shims to primary /mcp instead of taking over (no kill)", { timeout: 120000 }, async () => {
  const port: number = await freePort();
  const primary = new StdioHarness(port);
  let duplicate: StdioHarness | null = null;
  try {
    // 1. Primary answers initialize + full registered tools/list on stdio#1.
    await primary.initialize();
    const primaryTools = await primary.listTools();
    assert.equal(primaryTools.length, 140, `primary expected 140 tools, got ${primaryTools.length}`);
    assert.ok(primaryTools.some((t) => t.name === "bridge_attach"), "primary lists bridge_attach");

    // 2. Duplicate spawn connects on stdio#2 (only after the primary is bound,
    //    so /health is guaranteed to be the primary). In shim mode it does not
    //    bind or kill: it proxies to the primary's /mcp. Legacy takeover would
    //    have terminated the primary here.
    duplicate = new StdioHarness(port);
    await duplicate.initialize();
    const shimTools = await duplicate.listTools();
    assert.equal(shimTools.length, primaryTools.length, `shim tools/list expected ${primaryTools.length} passthrough tools, got ${shimTools.length}; duplicate stderr=${duplicate.stderrTail()}`);
    const primaryByName = new Map(primaryTools.map((t) => [t.name, t]));
    for (const t of shimTools) {
      const p = primaryByName.get(t.name);
      assert.ok(p, `shim tool ${t.name} exists on primary`);
      assert.deepEqual(t.inputSchema, p.inputSchema, `shim inputSchema for ${t.name} must be verbatim from primary`);
    }
    assert.ok(shimTools.some((t) => t.name === "bridge_attach"), "shim lists bridge_attach");
    assert.match(duplicate.stderr, new RegExp(`\\[roblox-mcp\\] shim: proxying to primary on ${port} \\(no takeover\\)`), `expected the shim mode stderr line; duplicate stderr=${duplicate.stderrTail()}`);

    // 3. tools/call through the shim reaches the PRIMARY's bridge state
    //    (bridge_attach without a Roblox client => ok:true, attached:false).
    const viaShim = toolJson(await duplicate.callTool("bridge_attach"));
    assert.equal(viaShim.ok, true, `bridge_attach via shim must return ok:true, got ${JSON.stringify(viaShim)}`);
    assert.equal(viaShim.attached, false, "no Roblox client attached in this test");
    assert.equal(viaShim.shim, undefined, "result must be the primary's payload, not a shim error envelope");

    // 4. No takeover: stdio#1 still answers tools/call bridge_attach.
    let viaPrimary: Record<string, unknown>;
    try {
      viaPrimary = toolJson(await primary.callTool("bridge_attach"));
    } catch (e) {
      assert.fail(
        `primary stopped answering after the duplicate spawn (takeover instead of shim?). ` +
          `If the bridge /mcp endpoint is not mounted yet, /health lacks mcpHttp:true and the duplicate ` +
          `falls back to the legacy takeover path by design. duplicate stderr=${duplicate.stderrTail()} | primary stderr=${primary.stderrTail()} | cause=${e instanceof Error ? e.message : String(e)}`,
      );
    }
    assert.equal(viaPrimary.ok, true, `bridge_attach on the primary must still return ok:true, got ${JSON.stringify(viaPrimary)}`);

    // 5. Shim exits code 0 on stdin close (clean stdio-close path).
    await duplicate.close();
    assert.equal(duplicate.exitCode, 0, `shim should exit 0 on stdin close, got ${String(duplicate.exitCode)}; stderr=${duplicate.stderrTail()}`);
  } finally {
    if (duplicate) await duplicate.close();
    await primary.close();
  }
});

test("shim surfaces primary death as a tool error result and stays alive", { timeout: 90000 }, async () => {
  const port: number = await freePort();
  const primary = new StdioHarness(port);
  const duplicateHolder: { shim: StdioHarness | null } = { shim: null };
  try {
    await primary.initialize();
    await primary.listTools();
    const shim = new StdioHarness(port);
    duplicateHolder.shim = shim;
    await shim.initialize();
    assert.equal(toolJson(await shim.callTool("bridge_attach")).ok, true, "shim call succeeds while primary is alive");
    assert.match(shim.stderr, new RegExp(`\\[roblox-mcp\\] shim: proxying to primary on ${port} \\(no takeover\\)`), `duplicate stderr=${shim.stderrTail()}`);

    // Primary dies (crash / host stop): shim calls must become tool errors.
    primary.child.kill();
    await primary.waitExit(5000);

    const deadCall = await shim.callTool("bridge_attach");
    assert.equal(deadCall.isError, true, `primary death must surface as isError:true, got ${JSON.stringify(deadCall)}; stderr=${shim.stderrTail()}`);
    const payload = toolJson(deadCall);
    assert.equal(payload.ok, false, `error payload must carry ok:false, got ${JSON.stringify(payload)}`);
    assert.equal(typeof payload.error, "string", `error payload must carry an error string, got ${JSON.stringify(payload)}`);
    assert.ok((payload.error as string).length > 0, "error string is non-empty");

    // Shim process survives and keeps answering (second call after the drop).
    assert.equal(shim.exitCode, null, `shim process must not crash on primary death; stderr=${shim.stderrTail()}`);
    const secondCall = await shim.callTool("bridge_attach");
    assert.equal(secondCall.isError, true, "second call after primary death is also a tool error");
    assert.equal(toolJson(secondCall).ok, false);

    await shim.close();
    assert.equal(shim.exitCode, 0, `shim should exit 0 on stdin close after primary death, got ${String(shim.exitCode)}`);
  } finally {
    if (duplicateHolder.shim) await duplicateHolder.shim.close();
    await primary.close();
  }
});
