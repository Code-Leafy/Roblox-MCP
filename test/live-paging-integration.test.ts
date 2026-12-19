// Live integration regressions found by probing the NEW build against a live
// client through the MCP boundary:
//   1. instance_find control fields (cursor/nextCursor/snapshotId/...) sat
//      inside `value`, were deep-enveloped by MB-16, so feeding the cursor
//      back failed input validation. Fixed by mirroring them top-level plain.
//   2. remote_list/network_list/script_list unwrap their array out of the
//      loader object, which dropped the Wish-4 paging envelope (and the
//      tool schemas lacked offset/cursor, so callers could not page at all).
//      Fixed by mirroring paging fields top-level and accepting offset/cursor.
//
// Loads src/tools.ts directly (resolve shim maps ./x.js -> ./x.ts) so the
// working tree is tested without rebuilding dist:
//   node --experimental-strip-types --test test/live-paging-integration.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";
import * as path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { ScriptLibrary } from "../dist/multi/scriptLibrary.js";
import { ResultCache } from "../dist/perf/cache.js";
import { GameProfileStore } from "../dist/analyze/profile.js";
import { VirtualFS } from "../dist/host/vfs.js";

registerHooks({
  resolve(specifier: string, context: { parentURL?: string }, nextResolve: (s: string, c: unknown) => unknown) {
    try {
      const parent = context.parentURL;
      if (parent && parent.startsWith("file:") && specifier.startsWith(".") && specifier.endsWith(".js")) {
        const parentPath = fileURLToPath(parent).replace(/\\/g, "/");
        if (parentPath.includes("/src/")) {
          const candidate = path.resolve(path.dirname(fileURLToPath(parent)), specifier.slice(0, -3) + ".ts");
          return nextResolve(pathToFileURL(candidate).href, context);
        }
      }
    } catch { /* fall through */ }
    return nextResolve(specifier, context);
  },
});

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { registerTools } = (await import(pathToFileURL(path.join(ROOT, "src", "tools.ts")).href)) as {
  registerTools: (...a: unknown[]) => void;
};

delete process.env.ROBLOX_MCP_TOKEN;

interface Call { kind: string; payload: Record<string, unknown>; third?: unknown }
interface ToolResultLike { content: { type: string; text?: string }[]; isError?: boolean }
type Handler = (args: Record<string, unknown>) => Promise<ToolResultLike>;

const CLIENTS = [
  { clientKey: "Solara#1", baseClientKey: "Solara", executor: "Solara", state: "connected", ready: true, connected: true, active: true, selected: false },
];

function isEnvelope(v: unknown): boolean {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  return r.trusted === false && typeof r.source === "string" && "data" in r;
}

async function setup(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(path.join(tmpdir(), "rblx-paging-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const calls: Call[] = [];
  const caps = {
    executor: "fake-executor", scannedAt: "2026-12-18T00:00:00.000Z",
    present: { decompile: "function" },
    missing: [],
  };

  const bridge = {
    async submitJob(kind: string, payload: Record<string, unknown> = {}, third?: unknown) {
      calls.push({ kind, payload, third });
      if (kind === "instance_find") {
        const off = typeof payload.cursor === "string" ? Number(payload.cursor) : 0;
        if (off === 0) {
          return {
            ok: true,
            value: {
              matches: [{ path: "game.Workspace.A", class: "Part", name: "A" }, { path: "game.Workspace.B", class: "Part", name: "B" }],
              totalSeen: 100, totalMatches: 5, limit: 2, cursor: "0", nextCursor: "2",
              truncated: false, cursorNote: "offset into the filtered matches of this snapshot; stale if the tree changes",
              snapshotAt: "2026-12-18T21:00:00Z", cached: false, snapshotId: "snap-1",
              cacheTtlMs: 30000, cacheCap: 4, refresh: false,
            },
          };
        }
        return {
          ok: true,
          value: {
            matches: [{ path: "game.Workspace.C", class: "Part", name: "C" }],
            totalSeen: 100, totalMatches: 5, limit: 2, cursor: String(off),
            truncated: false, cached: true, cacheAgeMs: 12, snapshotId: "snap-1",
            cacheTtlMs: 30000, cacheCap: 4, refresh: false,
          },
        };
      }
      if (kind === "remote_list" || kind === "network_list") {
        const off = typeof payload.offset === "number" ? payload.offset : Number(payload.cursor ?? 0);
        const arr = [
          { name: "Oven1", remotePath: `game.Workspace.Oven1`, path: `game.Workspace.Oven1`, class: "RemoteEvent" },
          { name: "Oven2", remotePath: `game.Workspace.Oven2`, path: `game.Workspace.Oven2`, class: "RemoteEvent" },
        ];
        return {
          ok: true,
          value: {
            remotes: arr, network: arr,
            total: 12, totalCount: 12, truncated: true, filter: payload.filter ?? null,
            offset: off, pageSize: arr.length, hasMore: true,
            nextOffset: off + arr.length, cursor: String(off + arr.length),
            pagingNote: "deterministic order (path, then name)",
            ...(kind === "network_list" ? { view: "network-module", note: "distinct network view", byClass: { RemoteEvent: 12 }, blankedResolved: 0 } : { blankedResolved: 0 }),
          },
        };
      }
      if (kind === "script_list") {
        const off = typeof payload.offset === "number" ? payload.offset : Number(payload.cursor ?? 0);
        const arr = [{ path: "game.Workspace.A.Script", class: "Script" }];
        return {
          ok: true,
          value: {
            scripts: arr, total: 50, truncated: true, scriptsScanned: 200,
            offset: off, pageSize: arr.length, hasMore: true,
            nextOffset: off + arr.length, cursor: String(off + arr.length),
            pagingNote: "deterministic order (path, then name)",
          },
        };
      }
      return { ok: true, value: { kind } };
    },
    getCapabilities() { return caps; },
    setCapabilities(r: unknown) { return r; },
    clientStatus() { return { clientKey: "Solara#1", executor: "fake-executor", connected: true, clients: CLIENTS }; },
    listClients() { return CLIENTS; },
    getLogs() { return []; },
  };

  const handlers = new Map<string, Handler>();
  const schemas = new Map<string, Record<string, unknown>>();
  const fakeServer = {
    registerTool(name: string, cfg: { inputSchema: Record<string, unknown> }, handler: Handler) {
      handlers.set(name, handler);
      schemas.set(name, cfg.inputSchema);
      return { enabled: true, enable() { this.enabled = true; }, disable() { this.enabled = false; } };
    },
    registerResource() { return { enabled: true, enable() {}, disable() {} }; },
  };

  const corpus = {
    async put() {}, async list() { return []; }, async get() { return ""; }, async search() { return []; },
  };
  const library = new ScriptLibrary({ bridge: bridge as never, storeDir: dir, env: {} });
  const cache = new ResultCache<unknown>();
  const profileStore = new GameProfileStore({ dir: path.join(dir, "profiles") });
  const exportsVfs = new VirtualFS(path.join(dir, "exports-root"));
  const shadowStore = { query() { return []; }, stats() { return { count: 0 }; } };

  registerTools(fakeServer as unknown as never, bridge as unknown as never, {
    platform: "win32",
    library: library as never,
    cache: cache as never,
    gameProfileStore: profileStore as never,
    remoteShadowStore: shadowStore as never,
    corpus: corpus as never,
    exportsVfs: exportsVfs as never,
    web: {
      placeInfo: async () => ({}), servers: async () => [], serversPage: async () => ({}),
      searchGames: async () => [], pickServer: async () => ({}), getCharts: async () => [],
      assetInfo: async (assetId: number) => ({ assetId, name: "Fake", type: "Asset" }),
    } as never,
  });
  return { calls, handlers, schemas };
}

function textOf(result: ToolResultLike): Record<string, unknown> {
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
}

test("live integration: instance_find mirrors control fields top-level as plain values and paging round-trips", async (t) => {
  const s = await setup(t);
  const page1 = textOf(await s.handlers.get("instance_find")!({ className: "Part", limit: 2, client: "Solara#1" }));
  assert.equal(page1.ok, true);
  assert.equal(page1.cursor, "0", "cursor plain top-level string");
  assert.equal(page1.nextCursor, "2", "nextCursor plain top-level string");
  assert.equal(page1.snapshotId, "snap-1", "snapshotId plain top-level string");
  assert.equal(page1.totalMatches, 5);
  assert.equal(page1.cached, false);
  assert.equal(page1.cacheTtlMs, 30000);
  for (const k of ["cursor", "nextCursor", "snapshotId"]) {
    assert.equal(isEnvelope(page1[k]), false, `top-level ${k} must not be an envelope`);
    assert.equal(typeof page1[k], "string");
  }
  // value payload is still wrapped (MB-16 preserved)
  const val = page1.value as Record<string, unknown>;
  assert.ok(isEnvelope(val.cursor), "value.cursor remains enveloped as game-derived payload");
  assert.ok(Array.isArray(val.matches));

  // Feed the top-level nextCursor back exactly as a caller would.
  const page2 = textOf(await s.handlers.get("instance_find")!({ className: "Part", limit: 2, cursor: page1.nextCursor, client: "Solara#1" }));
  assert.equal(page2.ok, true);
  assert.equal(page2.cursor, "2", "cursor echoed for page 2");
  assert.equal(page2.nextCursor, undefined, "no nextCursor on last page");
  assert.equal(page2.cached, true, "cache hit reported");
  assert.equal(page2.cacheAgeMs, 12);
  const findCall = s.calls.filter((c) => c.kind === "instance_find").pop();
  assert.equal(findCall?.payload.cursor, "2", "normalized cursor reached loader");
});

test("live integration: list tools preserve paging envelope top-level and accept offset/cursor", async (t) => {
  const s = await setup(t);
  const cases: Array<[string, string]> = [["remote_list", "remotes"], ["network_list", "remotes"], ["script_list", "scripts"]];
  for (const [tool, arrKey] of cases) {
    const schema = s.schemas.get(tool)!;
    assert.ok("offset" in schema, `${tool} schema accepts offset`);
    assert.ok("cursor" in schema, `${tool} schema accepts cursor`);
    const r = textOf(await s.handlers.get(tool)!({ limit: 2, offset: 4, filter: "x", client: "Solara#1" }));
    assert.equal(r.ok, true, `${tool} ok`);
    assert.ok(Array.isArray(r.value), `${tool} value stays an array`);
    assert.equal(r.offset, 4, `${tool} offset mirrored top-level`);
    assert.equal(r.pageSize, tool === "script_list" ? 1 : 2, `${tool} pageSize mirrored`);
    assert.equal(r.hasMore, true, `${tool} hasMore mirrored`);
    assert.equal(r.nextOffset, tool === "script_list" ? 5 : 6, `${tool} nextOffset mirrored`);
    assert.equal(r.cursor, String(tool === "script_list" ? 5 : 6), `${tool} cursor mirrored`);
    assert.equal(typeof r.pagingNote, "string");
    assert.equal(isEnvelope(r.nextOffset), false, `${tool} nextOffset plain`);
    assert.equal(isEnvelope(r.cursor), false, `${tool} cursor plain`);
    // Loader actually received the offset (and a cursor alias works too).
    const call = s.calls.filter((c) => c.kind === tool).pop();
    assert.equal(call?.payload.offset, 4, `${tool} offset forwarded to loader`);
    const r2 = textOf(await s.handlers.get(tool)!({ limit: 2, cursor: "4", client: "Solara#1" }));
    assert.equal(r2.ok, true);
    const call2 = s.calls.filter((c) => c.kind === tool).pop();
    assert.equal(call2?.payload.cursor, "4", `${tool} cursor forwarded to loader`);
    assert.equal(r2.offset, 4, `${tool} cursor alias paged the loader`);
  }
});
