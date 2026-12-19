// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Roblox-MCP server entry point — start here if you only have the code.
 *
 * WHAT:  MCP server (stdio, 139 tools) + loopback bridge (127.0.0.1) linking
 *        your AI client to roblox/loader.lua inside a Roblox executor.
 * RUN:   npm install && npm run build && npm start
 *        — or point your MCP client at dist/server.js (see mcp.example.json).
 * ENV:   ROBLOX_MCP_PORT (default 8787) · ROBLOX_MCP_TOKEN (optional shared
 *        secret) · ROBLOX_MCP_DEBUG=1 · ROBLOX_MCP_DYNAMIC_TOOLS=0.
 * DOCS:  docs/TUTORIAL.md (beginners) · docs/GUIDE.md (setup) ·
 *        docs/reference.md (tool contract) · SECURITY.md (threat model).
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { anchoredStateDir, createBridge, isAddressInUse, probeExistingInstance, removeServerLock, shouldExitAsDuplicate, takeoverFromLockHolder, writeServerLock, type CapabilityReport } from "./bridge.js";
import { join } from "node:path";
import { registerTools, installDynamicToolWiring, dynamicToolsEnabled } from "./tools.js";
import { resolveShimToken, runShimMode, shimModeAvailable } from "./multi/mcpShim.js";
import { ProbeRunner, type ProbeReport } from "./probe/runner.js";
import {
  focus,
  launchUri,
  listRoblox,
  restart,
  host_close_roblox,
  sendClick,
  sendKey,
  sendType,
} from "./host/windows.js";
import { captureWindow, captureVideo } from "./host/screenshot.js";
import { buildDeepLink, createRobloxWebClient } from "./host/robloxWeb.js";
import { ScriptLibrary } from "./multi/scriptLibrary.js";
import { GameProfileStore } from "./analyze/profile.js";
import { RemoteShadowStore } from "./multi/remoteShadow.js";
import { RemoteSchemaLearner, RemoteSchemaStore } from "./multi/remoteSchema.js";
import { ResultCache } from "./perf/cache.js";
import { UndoLedger } from "./multi/undoLedger.js";
import { WatcherEngine } from "./multi/watchers.js";
import { JobRegistry } from "./multi/jobRegistry.js";
import { ScriptCorpus } from "./multi/corpus.js";
import { VirtualFS } from "./host/vfs.js";
import { DurabilityStore } from "./multi/durability.js";
import { WATERMARK } from "./watermark.js";

async function main(): Promise<void> {
  const bridge = createBridge();
  let takeoverBound = false;
  try {
    await bridge.start();
  } catch (e) {
    // Single-instance: a duplicate MCP server (per-client spawn) must not die
    // with a fatal EADDRINUSE stack. The /health probe is authoritative.
    // Hosts expect THEIR spawn to serve stdio, so prefer takeover: terminate
    // the lockfile holder and retry listen once (newest spawn wins). Only
    // when takeover is impossible (no live lock holder) exit cleanly code 0.
    if (isAddressInUse(e)) {
      const health = await probeExistingInstance(bridge.port, { timeoutMs: 800 });
      // Primary serves MCP over HTTP (bridge /mcp): this duplicate spawn is a
      // SHIM, not a successor. Proxy stdio MCP to the primary's /mcp endpoint
      // and never touch the port or the lock holder (the primary keeps serving
      // every session it already had). Exits code 0 when stdin closes.
      if (shimModeAvailable(health)) {
        try {
          await runShimMode({ port: bridge.port, token: resolveShimToken() });
        } catch (shimErr) {
          console.error(`[roblox-mcp] shim: failed to attach to primary on ${bridge.port}: ${shimErr instanceof Error ? shimErr.message : String(shimErr)}; exiting duplicate cleanly`);
        }
        process.exit(0);
      }
      if (shouldExitAsDuplicate(health, bridge.port)) {
        let boundAfterTakeover = false;
        // Rounds of (takeover → bind retries): a host respawn may grab the
        // port between our kill and our bind — re-read the lock and take
        // over again so the newest spawn still wins instead of clean-exiting.
        for (let round = 0; round < 3 && !boundAfterTakeover; round++) {
          const tookOver = await takeoverFromLockHolder(bridge.port).catch(() => false);
          if (!tookOver) break;
          for (let attempt = 0; attempt < 6 && !boundAfterTakeover; attempt++) {
            try {
              await bridge.start();
              boundAfterTakeover = true;
            } catch (e2) {
              if (!isAddressInUse(e2)) throw e2;
              await new Promise((r) => setTimeout(r, 600));
            }
          }
          if (!boundAfterTakeover) {
            const hNow = await probeExistingInstance(bridge.port, { timeoutMs: 800 });
            if (!shouldExitAsDuplicate(hNow, bridge.port)) break;
          }
        }
        if (boundAfterTakeover) {
          takeoverBound = true;
          console.error(`[roblox-mcp] took over port ${bridge.port} from previous instance; listening`);
        }
        if (boundAfterTakeover) {
          // fall through to normal startup below
        } else {
          console.error(`[roblox-mcp] another instance already listening on ${bridge.port}; exiting duplicate cleanly`);
          try { process.stdin.destroy(); } catch { /* stdio close attempt */ }
          process.exit(0);
          return;
        }
      }
    }
    if (!takeoverBound) throw e;
  }
  // Advisory .roblox-mcp/server.lock; removed on graceful exit. Carries the
  // holder nonce + token hash so a duplicate spawn can prove identity
  // (pid + nonce/token-file match) before any takeover kill.
  writeServerLock(bridge.port, anchoredStateDir(), { nonce: bridge.lockNonce, token: bridge.getBridgeToken() });
  console.error(`[roblox-mcp] bridge listening on http://127.0.0.1:${bridge.port} | ${WATERMARK}`);

  const server = new McpServer({ name: "roblox-mcp", version: "1.0.1" });
  const web = createRobloxWebClient();
  const cache = new ResultCache();
  const STATE_DIR = anchoredStateDir();
  const library = new ScriptLibrary({ bridge, storeDir: join(STATE_DIR, "library") });
  const gameProfileStore = new GameProfileStore({ dir: join(STATE_DIR, "profiles") });
  const undoLedger = new UndoLedger(); // in-memory instance-mutation undo (instance_undo)
  const bridgeSubmitter = {
    submitJob: (kind: string, payload: unknown, opts?: { clientKey?: string; timeoutMs?: number }) =>
      bridge.submitJob(kind, payload, opts ?? {}),
  };
  // Durability: debounced atomic snapshots to .roblox-mcp/state.json covering
  // watcher specs (restored STOPPED), finished job records, capped shadow
  // events, and bridge logs (exportLogs/restoreLogs seam). Engines schedule a
  // snapshot from their onChange hooks; restore() also feeds logs back
  // through the bridge seam. Schedule/flush failures never block startup.
  const durabilityState: { savedAt: number | null; restored: boolean; filePath?: string } = { savedAt: null, restored: false };
  const durability = new DurabilityStore({ dir: STATE_DIR, logs: bridge });
  durabilityState.filePath = durability.filePath;
  let watcherEngineRef: WatcherEngine | undefined;
  let jobRegistryRef: JobRegistry | undefined;
  let remoteShadowStoreRef: RemoteShadowStore | undefined;
  let probeRunnerRef: ProbeRunner | undefined;
  let remoteSchemaStoreRef: RemoteSchemaStore | undefined;
  const scheduleDurability = (): void => {
    try {
      durability.schedule({
        watchers: watcherEngineRef?.exportState(),
        jobs: jobRegistryRef?.exportState(),
        shadow: remoteShadowStoreRef?.exportState(),
        probes: probeRunnerRef?.exportState(),
        schemas: remoteSchemaStoreRef?.exportState(),
        logs: bridge.exportLogs(),
      });
      durabilityState.savedAt = Date.now();
    } catch { /* durability is best-effort; mutations already succeeded in-memory */ }
  };
  // Shadow appends are hot: throttle durability snapshots to at most one per
  // 5s (trailing timer unref'd; shutdown flush persists the latest anyway).
  let lastShadowSchedule = 0;
  let shadowTimer: NodeJS.Timeout | null = null;
  const scheduleShadowDurability = (): void => {
    const now = Date.now();
    if (now - lastShadowSchedule >= 5000) {
      lastShadowSchedule = now;
      scheduleDurability();
    } else if (!shadowTimer) {
      shadowTimer = setTimeout(() => {
        shadowTimer = null;
        lastShadowSchedule = Date.now();
        scheduleDurability();
      }, Math.max(0, 5000 - (now - lastShadowSchedule)));
      if (typeof shadowTimer.unref === "function") shadowTimer.unref();
    }
  };
  const watcherEngine = new WatcherEngine({ bridge: bridgeSubmitter as never, onChange: scheduleDurability }); // watch_* tools
  watcherEngineRef = watcherEngine;
  const jobRegistry = new JobRegistry({ bridge: bridgeSubmitter as never, onChange: scheduleDurability }); // job_* async tools
  jobRegistryRef = jobRegistry;
  const remoteShadowStore = new RemoteShadowStore({ onChange: scheduleShadowDurability }); // store defaults (200/remote, 10000 global, 16KiB)
  remoteShadowStoreRef = remoteShadowStore;
  const remoteSchemaStore = new RemoteSchemaStore({ onChange: scheduleDurability });
  remoteSchemaStoreRef = remoteSchemaStore;
  const probeRunner = new ProbeRunner({
    bridge,
    bridgeUrl: `http://127.0.0.1:${bridge.port}`,
    onRunComplete: () => scheduleDurability(),
  });
  probeRunnerRef = probeRunner;
  try {
    const restored = await durability.restore();
    durabilityState.restored = restored.restored;
    if (restored.restored && restored.snapshot) {
      const snap = restored.snapshot;
      try { if (snap.watchers !== undefined) watcherEngine.restoreState(snap.watchers); } catch { /* per-module restore is best-effort */ }
      try { if (snap.jobs !== undefined) jobRegistry.restoreState(snap.jobs); } catch { /* best-effort */ }
      try { if (snap.shadow !== undefined) remoteShadowStore.restoreState(snap.shadow); } catch { /* best-effort */ }
      try { if (snap.probes !== undefined) probeRunner.restoreState(snap.probes); } catch { /* best-effort; stale scanVersions miss naturally */ }
      try { if (snap.schemas !== undefined) remoteSchemaStore.restoreState(snap.schemas); } catch { /* best-effort */ }
      // No persisted schemas section: derive them once from restored shadow events.
      try {
        if (snap.schemas === undefined && snap.shadow !== undefined) {
          const learned = new RemoteSchemaLearner({ store: remoteShadowStore as never }).learn();
          if (learned.length > 0) remoteSchemaStore.remember(learned);
        }
      } catch { /* best-effort */ }
      // Logs are restored inside durability.restore() via the bridge seam.
      console.error(`[roblox-mcp] durability state restored from ${durability.filePath} (watchers restored stopped)`);
    } else if (restored.warnings.length > 0) {
      console.error(`[roblox-mcp] durability: ${restored.warnings.join("; ")}`);
    }
  } catch (e) {
    console.error(`[roblox-mcp] durability restore failed (starting fresh): ${e instanceof Error ? e.message : String(e)}`);
  }
  const corpus = new ScriptCorpus({ vfs: new VirtualFS(join(STATE_DIR, "corpus")) }); // scripts_search_corpus + harvest sink
  const exportsVfs = new VirtualFS(STATE_DIR); // saveinstance_retrieve lands under exports/
  const probeReports = new Map<string, ProbeReport>();
  const capabilitiesByClient = new Map<string, CapabilityReport>();
  const handles = registerTools(server, bridge, {
    cache,
    library,
    gameProfileStore,
    remoteShadowStore,
    undoLedger,
    watcherEngine,
    jobRegistry,
    corpus,
    exportsVfs,
    buildDeepLink,
    probeRunner,
    probeReports,
    capabilitiesByClient,
    durabilityState,
    web: {
      placeInfo: (placeId) => web.placeInfo(placeId),
      servers: (placeId, opts) => web.servers(placeId, opts),
      serversPage: (placeId, opts) => web.serversPage(placeId, opts),
      searchGames: (keyword, opts) => web.searchGames(keyword, opts),
      pickServer: (placeId, opts) => web.pickServer(placeId, opts),
      getCharts: (opts) => web.getCharts(opts ?? {}),
      assetInfo: (assetId) => web.assetInfo(assetId),
    },
    host: {
      platform: process.platform,
      listRoblox: () => listRoblox(),
      focus: (target) => focus(target),
      restart: (pid, opts) => restart(pid, opts ?? {}),
      closeRoblox: (pid, opts) => host_close_roblox(pid, opts ?? {}),
      launchUri: (uri) => launchUri(uri),
      sendClick: (args) => sendClick(args),
      sendKey: (args) => sendKey(args),
      sendType: (args) => sendType(args),
      captureWindow: (hwnd, opts) => captureWindow(hwnd, opts ?? {}),
      captureVideo: (opts) => captureVideo(opts ?? {}),
    },
  });
  // Initial pessimistic enablement BEFORE connect: no client => the 8
  // capability-gated tools stay hidden (SDK list_changed no-ops pre-connect).
  const wiring = installDynamicToolWiring({
    server, bridge, handles, probeRunner, probeReports, capabilitiesByClient,
    platform: process.platform,
  });

  // Catalog-staleness mitigation: clients that connected early may have cached
  // the pre-connect (pessimistic) tool list. SDK API (verified): underlying
  // Server (server.server) exposes `oninitialized?: () => void` (server/index.d.ts)
  // fired when the client sends `initialized`; and McpServer.sendToolListChanged(): void
  // (server/mcp.d.ts; underlying Server.sendToolListChanged(): Promise<void>).
  // On initialize completion, refresh enablement once and explicitly emit
  // list_changed. Guarded + no-op when dynamic tools are disabled via env.
  try {
    const underlying = server.server as unknown as { oninitialized?: () => void };
    underlying.oninitialized = () => {
      if (!dynamicToolsEnabled()) return;
      try { wiring.applyNow(); } catch { /* refresh is best-effort */ }
      try {
        const maybe = server as unknown as { sendToolListChanged?: () => unknown };
        if (typeof maybe.sendToolListChanged === "function") void maybe.sendToolListChanged();
        else void (underlying as unknown as { sendToolListChanged?: () => unknown }).sendToolListChanged?.();
      } catch { /* pre-connect / unsupported: no-op */ }
    };
  } catch { /* SDK shape differs: startup enablement already applied above */ }

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[roblox-mcp] MCP stdio ready (${handles.size} tools registered; dynamicTools=${dynamicToolsEnabled()})`);

  // Serve the same McpServer over MCP Streamable HTTP at the bridge's /mcp
  // endpoint (duplicate spawns become shims proxying here). Attached AFTER the
  // stdio connect: SDK 1.32.2 Protocol.connect() is once-only and the bridge
  // decides its mode lazily at the first /mcp session — with stdio already
  // owning the transport the bridge uses its swap path and never attempts a
  // second connect(). Optional call so builds pass whether or not the bridge
  // side has landed.
  const mcpHost = bridge as unknown as { setMcpServer?: (s: McpServer) => void };
  if (typeof mcpHost.setMcpServer === "function") {
    try {
      mcpHost.setMcpServer(server);
    } catch (e) {
      console.error(`[roblox-mcp] bridge /mcp mount failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`[roblox-mcp] ${signal}, shutting down`);
    try {
      durability.schedule({
        watchers: watcherEngine.exportState(),
        jobs: jobRegistry.exportState(),
        shadow: remoteShadowStore.exportState(),
        probes: probeRunner.exportState(),
        schemas: remoteSchemaStore.exportState(),
        logs: bridge.exportLogs(),
      });
      await durability.flush();
      if (shadowTimer) { clearTimeout(shadowTimer); shadowTimer = null; }
      durabilityState.savedAt = Date.now();
    } catch { /* ignore */ }
    removeServerLock();
    try { watcherEngine.stopAll(); } catch { /* ignore */ }
    try { wiring.dispose(); } catch { /* ignore */ }
    try { await server.close(); } catch { /* ignore */ }
    try { await bridge.stop(); } catch { /* ignore */ }
    process.exit(0);
  };
  process.on("SIGINT", () => { void shutdown("SIGINT"); });
  process.on("SIGTERM", () => { void shutdown("SIGTERM"); });
}

main().catch((e: unknown) => {
  console.error("[roblox-mcp] fatal:", e);
  process.exit(1);
});
