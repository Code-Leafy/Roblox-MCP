// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Single-instance SHIM mode.
//
// Historically a duplicate `dist/server.js` spawn (one per MCP host session)
// took over the bridge port ("newest spawn wins"), killing the previous
// instance mid-call and breaking every other agent. When the primary bridge
// advertises MCP Streamable HTTP at POST /mcp (`/health` carries
// `mcpHttp: true`), duplicates instead become a SHIM: a stdio MCP server whose
// tools are pass-throughs to the primary's /mcp endpoint. No port is bound,
// no process is killed, and the primary keeps serving every session it had.
//
// Wire shape (frozen contract):
//   - tool list: names / descriptions / inputSchemas copied VERBATIM from the
//     primary's tools/list (re-listed at startup, then on a 30s poll that
//     emits tools/list_changed when the set or a definition differs).
//   - tools/call: forwarded as client.callTool(name, args); the primary's
//     result content / isError come back verbatim.
//   - any SDK client failure (primary died mid-call, transport error, unknown
//     session) is surfaced as a tool error result `{ok:false,error}` with
//     isError:true — it never crashes the shim process. The client is dropped
//     and transparently re-created on the next call.
//   - token: ROBLOX_MCP_TOKEN env else the persisted <state dir>/bridge-token
//     (same resolution as probeExistingInstance in bridge.ts).
//
// Why the low-level `Server` (and not `McpServer.registerTool`): SDK 1.32.2
// `registerTool` only accepts a Zod schema or raw shape and *regenerates* the
// JSON schema in tools/list from it — it throws on a plain JSON Schema object
// ("inputSchema must be a Zod schema or raw shape"). Verbatim passthrough of
// the primary's inputSchemas therefore requires the protocol-level request
// handlers below (the same handlers McpServer itself installs).
//
// Known v1 limitation: a static snapshot would miss tools the primary adds or
// removes later (dynamic tool wiring). The 30s re-list poll closes that gap for
// list visibility and the call path never filters by local snapshot, so a
// newly appeared tool is callable even before the poll sees it. There is no
// push notification from the primary — propagation latency is bounded by the
// poll interval (30s default).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { readBridgeTokenFile, TOKEN_HEADER } from "../bridge.js";

/** Default endpoint path on the primary bridge. */
export const SHIM_ENDPOINT = "/mcp";
/** Re-list interval (ms) against the primary; see the limitation note above. */
export const SHIM_LIST_POLL_MS = 30_000;

/**
 * True when a /health body says the primary serves MCP over HTTP at /mcp.
 * Frozen contract: `mcpHttp: true`. Tolerates `{mounted: true}` shape too so a
 * richer object form from a future bridge still selects shim mode.
 */
export function shimModeAvailable(health: unknown): boolean {
  if (!health || typeof health !== "object" || Array.isArray(health)) return false;
  const value = (health as Record<string, unknown>)["mcpHttp"];
  if (value === true) return true;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return (value as Record<string, unknown>)["mounted"] === true;
  }
  return false;
}

/**
 * Token the shim presents to the primary's /mcp endpoint: ROBLOX_MCP_TOKEN
 * env override, else the persisted per-session token file of the anchored
 * state dir (what the primary generated when it bound the port).
 */
export function resolveShimToken(): string | null {
  const env = process.env.ROBLOX_MCP_TOKEN;
  if (typeof env === "string" && env.trim().length > 0) return env.trim();
  return readBridgeTokenFile();
}

export interface ShimModeOptions {
  /** Primary bridge port (same value the primary bound). */
  port: number;
  /** Explicit token override; default resolveShimToken(). */
  token?: string | null;
  /** Endpoint path on the primary (default "/mcp"). */
  endpoint?: string;
  /** Re-list poll interval in ms (default 30_000; 0 disables polling). */
  listPollMs?: number;
}

/** A tool error result: `{ok:false,error}` JSON text, isError:true. */
function shimErrorResult(err: unknown, tool?: string): CallToolResult {
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({ ok: false, error: message, ...(tool ? { tool } : {}), shim: true }),
      },
    ],
    isError: true,
  };
}

/** Forward only the fields the MCP Tool schema defines, inputSchema verbatim. */
function toShimTool(t: Tool): Tool {
  return {
    name: t.name,
    ...(t.title !== undefined ? { title: t.title } : {}),
    ...(t.description !== undefined ? { description: t.description } : {}),
    inputSchema: t.inputSchema,
    ...(t.outputSchema !== undefined ? { outputSchema: t.outputSchema } : {}),
    ...(t.annotations !== undefined ? { annotations: t.annotations } : {}),
    ...(t._meta !== undefined ? { _meta: t._meta } : {}),
  };
}

function sameToolSet(a: readonly Tool[], b: readonly Tool[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) return false;
  }
  return true;
}

/** Page through the primary's tools/list (single page for roblox-mcp today). */
async function fetchAllTools(client: Client): Promise<Tool[]> {
  const out: Tool[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const res = await client.listTools(cursor ? { cursor } : undefined);
    for (const t of res.tools) out.push(t);
    if (!res.nextCursor) break;
    cursor = res.nextCursor;
  }
  return out;
}

/**
 * Run as a stdio MCP shim proxying to the primary bridge at
 * http://127.0.0.1:<port><endpoint>. Resolves after the stdio transport closes
 * (caller exits with code 0). Throws when the initial connection to the
 * primary fails.
 */
export async function runShimMode(opts: ShimModeOptions): Promise<void> {
  const port = opts.port;
  const endpoint = typeof opts.endpoint === "string" && opts.endpoint.startsWith("/") ? opts.endpoint : SHIM_ENDPOINT;
  const token = opts.token === undefined ? resolveShimToken() : opts.token;
  const url = new URL(`http://127.0.0.1:${port}${endpoint}`);

  // Fresh Client per (re)connect: SDK Protocol.connect() is once-only, and a
  // dead primary leaves the old client unusable.
  const newClient = async (): Promise<Client> => {
    const c = new Client({ name: "roblox-mcp-shim", version: "1.0.2" }, { capabilities: {} });
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: token ? { headers: { [TOKEN_HEADER]: token } } : {},
    });
    await c.connect(transport);
    return c;
  };

  let liveClient: Client | null = await newClient();
  let reconnecting: Promise<Client | null> | null = null;
  const ensureClient = async (): Promise<Client> => {
    if (liveClient) return liveClient;
    if (!reconnecting) {
      reconnecting = newClient()
        .then((c) => {
          liveClient = c;
          return c;
        })
        .catch(() => null)
        .finally(() => {
          reconnecting = null;
        });
    }
    const c = await reconnecting;
    if (!c) throw new Error(`primary on 127.0.0.1:${port}${endpoint} is not reachable`);
    return c;
  };
  const dropClient = (c: Client): void => {
    if (liveClient === c) liveClient = null;
    try {
      void c.close().catch(() => undefined);
    } catch {
      /* already closed */
    }
  };

  // Snapshot first so early tools/list already reflects the primary.
  let tools: Tool[] = (await fetchAllTools(liveClient)).map(toShimTool);
  let refreshFailed = false;

  const server = new Server(
    { name: "roblox-mcp-shim", version: "1.0.2" },
    { capabilities: { tools: { listChanged: true } } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const name = request.params.name;
    const args: Record<string, unknown> = request.params.arguments ?? {};
    let c: Client;
    try {
      c = await ensureClient();
    } catch (e) {
      return shimErrorResult(e, name);
    }
    try {
      const result = await c.callTool({ name, arguments: args });
      const out: CallToolResult = { content: result.content as CallToolResult["content"] };
      if (result.isError !== undefined) out.isError = result.isError as boolean;
      const structured = (result as { structuredContent?: unknown }).structuredContent;
      if (structured !== undefined) (out as { structuredContent?: unknown }).structuredContent = structured;
      return out;
    } catch (e) {
      // Transport/protocol failure (primary died mid-call, session lost, ...):
      // surface it as a tool error and drop the client; the next call retries.
      dropClient(c);
      return shimErrorResult(e, name);
    }
  });

  let refreshInFlight: Promise<void> | null = null;
  const refreshTools = async (): Promise<void> => {
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = (async () => {
      try {
        const c = await ensureClient();
        const next = (await fetchAllTools(c)).map(toShimTool);
        if (refreshFailed) {
          refreshFailed = false;
          console.error(`[roblox-mcp] shim: primary /mcp reachable again (${next.length} tools)`);
        }
        const changed = !sameToolSet(tools, next);
        tools = next;
        if (changed) {
          try {
            await server.sendToolListChanged();
          } catch {
            /* not connected yet / transport closed */
          }
        }
      } catch (e) {
        if (!refreshFailed) {
          refreshFailed = true;
          console.error(`[roblox-mcp] shim: tools re-list failed (keeping ${tools.length} tools): ${e instanceof Error ? e.message : String(e)}`);
        }
      } finally {
        refreshInFlight = null;
      }
    })();
    return refreshInFlight;
  };

  const pollMs = typeof opts.listPollMs === "number" && opts.listPollMs >= 0 ? opts.listPollMs : SHIM_LIST_POLL_MS;
  let pollTimer: NodeJS.Timeout | null = null;
  if (pollMs > 0) {
    pollTimer = setInterval(() => {
      void refreshTools();
    }, pollMs);
    if (typeof pollTimer.unref === "function") pollTimer.unref();
  }

  // Log ONCE on stderr (stdout is the stdio protocol channel).
  console.error(`[roblox-mcp] shim: proxying to primary on ${port} (no takeover)`);

  let closing = false;
  let resolveClosed: () => void = () => undefined;
  const closed = new Promise<void>((resolveP) => {
    resolveClosed = resolveP;
  });
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    try {
      await server.close();
    } catch {
      /* ignore */
    }
    const c = liveClient;
    liveClient = null;
    if (c) {
      try {
        await c.close();
      } catch {
        /* ignore */
      }
    }
    try {
      process.stdin.pause();
    } catch {
      /* ignore */
    }
    resolveClosed();
  };

  const transport = new StdioServerTransport();
  await server.connect(transport);

  process.stdin.once("end", () => {
    void shutdown();
  });
  process.stdin.once("close", () => {
    void shutdown();
  });
  const onSignal = (): void => {
    void shutdown().then(() => process.exit(0));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  await closed;
}
