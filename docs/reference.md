# Roblox-MCP — full reference

The complete tool, bridge, and capability-gating reference for Roblox-MCP.
For installation and daily use, start with the [User Guide](GUIDE.md) and
the [README](../README.md); this page is the deep reference behind them.

An MCP (Model Context Protocol) server that lets an LLM/MCP client drive a
Roblox client running an executor, through a loopback-only HTTP bridge and a
Luau loader pasted into the executor.

## Philosophy: no guessing, runtime scan first

Executor APIs vary wildly between executors and versions: one exposes
`decompile`, another only `getscriptbytecode`, a third `request` under
`syn.request`, and so on. This project **never assumes** a function exists.

- `roblox/loader.lua` runs a runtime scan of the actual environment it is
  loaded into (a 121-API scanner over the research catalog) and reports what is really present
  (name -> `typeof`) and what is missing.
- The bridge caches that `CapabilityReport`; `executor_capabilities` returns it.
- Capability-gated tools (decompile, screenshot, remote spy, input, …) check
  the cached scan via `gate()` in `src/tools.ts` **before** dispatching. If the
  required API was not detected — or no scan has happened yet — the tool
  returns an error explaining what's missing instead of firing a guessed call
  into the client.
- `src/capabilities.ts` + `capabilities.json` (generated from
  `research/executor-api.json`) provide a pure resolver:
  `resolveCapabilities(report)` maps raw scan keys (canonical names, aliases,
  and `namespace.name` forms such as `syn.request`) onto canonical APIs, and
  `missingExplanation(tool, resolution)` explains per-tool blocks.

If it wasn't in the scan, it isn't called. That is the whole design.

## Architecture

```
LLM / MCP client
        │  stdio (JSON-RPC, MCP)
        ▼
dist/server.js ── src/server.ts ── McpServer (177 tools + 7 resources + 3 prompts, src/tools.ts)
        │
        │  in-process
        ▼
Bridge (src/bridge.ts) ── HTTP on 127.0.0.1:$ROBLOX_MCP_PORT (default 8787)
        │  GET /poll (long-poll) · POST /result · POST/GET /capabilities
        │  GET /loader.lua · GET /health · POST /log
        ▼
roblox/loader.lua ── pasted into / executed by your Roblox executor
        │  polls the bridge, runs jobs (execute, scan, instance_tree, …),
        │  POSTs results back
        ▼
Roblox client (inside the executor's Luau environment)
```

The MCP server and the bridge are the same process: starting the server
starts the bridge. The loader is the only thing running inside Roblox, and it
only talks to loopback.

## Quickstart

Prereqs: Node.js (developed/tested on Node 26), a Roblox executor that
supports HTTP requests from Luau (see Troubleshooting).

```bash
npm install
npm run build
```

Wire it into your MCP client. Copy `mcp.example.json` — or merge its
`mcpServers` entry into your existing config — and fix the placeholder path
to this project's absolute path:

```json
{
  "mcpServers": {
    "roblox": {
      "command": "node",
      "args": ["C:\\path\\to\\Roblox-MCP\\dist\\server.js"],
      "env": { "ROBLOX_MCP_PORT": "8787" }
    }
  }
}
```

Then start your MCP client (which spawns the server + bridge), and load the
loader into your executor — either fetch it:

```
GET http://127.0.0.1:8787/loader.lua
```

and paste/run the result in the executor, or open `roblox/loader.lua` from
this repo and paste that. The loader long-polls `/poll` and answers jobs.

**First call, always:** `executor_capabilities`. This dispatches a `scan` job,
caches the report, and returns the present/missing matrix (`executor_status`
also shows the cached summary without dispatching). Only after a successful
scan will gated tools dispatch; before any scan they return a "no scan cached
yet" error telling you to load the loader and scan.

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `ROBLOX_MCP_PORT` | `8787` | Loopback port for the bridge (`127.0.0.1` only). The loader's `BRIDGE_URL` must point at the same port. |
| `ROBLOX_MCP_TOKEN` | *(unset)* | Optional shared secret. When set, every bridge request must send header `x-roblox-mcp-token: <token>`; requests without it get `401`. The loader must be configured with the same token to poll. |
| `ROBLOX_MCP_DEBUG` | *(unset)* | Set to `1` for bridge debug logs (poll waiter/job lifecycle) on stderr. Useful when diagnosing hangs — see Troubleshooting. |
| `ROBLOX_MCP_DYNAMIC_TOOLS` | *(unset; on)* | Set to `0` to disable dynamic tool listing: every registered tool (177) is listed regardless of capabilities/probes (the escape hatch). Any other value keeps capability-based hiding on. See *Dynamic tools (AUTO-TOOLS)* below. |

## Platform support: win32 host only

The MCP server and the loader run anywhere Node + a Roblox executor do, but
**host-side tools are Windows-only**: the `host_*` family (window list, focus,
screenshot, clipboard, close) and `autoexec_install` require `win32`. On
macOS/Linux they stay unlisted and, if called, return the structured
`unsupported_platform` error — no fallback host implementation is attempted.
Executor-side tools (the client-job family) are platform-independent: they run
inside Roblox, driven by the loader.

## Tools (177 registered)

All tools are registered in `src/tools.ts` (177 registered; 89 listed at
dynamic startup on win32 with no client and 88 gated until the scan/probes
enable them — 65 of the gated tools are capability-gated; see *Dynamic
tools*). `timeoutMs`
(default 30000) and an optional per-call `client` routing arg are accepted by
job-dispatching tools. "Gated" = blocked until the cached scan shows at
least one of the listed APIs; gated failures now carry
`code: "capability_gate_blocked"` (route errors keep their
`unknown_client` / `client_ambiguous` / `client_offline` codes), and
`executor_execute` preflight blocks carry `code: "preflight_blocked"`.

### Newer tool groups (beyond the legacy table below)

| Group | Tools | Notes |
| --- | --- | --- |
| Explorer | `instance_properties`, `instance_find`, `class_histogram`, `services_inventory`, `game_explorer_report` | Loader reads + server-side completeness report (payload-only offline mode supported) |
| Presentation | `game_tree_render`, `game_profile_report`, `remote_inventory`, `script_beautify`, `script_outline` | Tree/remote rendering; beautify/outline decompile-gated like `script_decompile` |
| DISCOVER | `script_analyze`, `bytecode_constants`, `game_profile` | Server-side source/bytecode analysis + stored `GameProfileStore` (get/ingest/search/diff, plus `history`/`diff_history` version actions: `history{placeId}`, `diff_history{placeId,fromIndex?,toIndex?}` -> count deltas + capped added/removed; `what_changed{placeId,fromIndex?,toIndex?}` -> first-class added/removed scripts/remotes/urls + counts; `shape:"compact"` on get/ingest returns `compactProfile`) |
| Phase-1 wiring | `executor_compile`, `reference_graph`, `game_brief` | `executor_compile{code,client?}` loadstring-gated compile-check (loader `compile` job soft verdict `{compiled,error?}` passthrough; never runs code, no preflight scan; stale loaders lack the handler until self-update and errors surface honestly). `reference_graph{action,name?,path?,target?,placeId?,limit?}` (`summary`/`remote`/`script`/`requires`) builds the corpus reference graph (+ remote-schema join when learned schemas exist); empty corpus -> typed `ok:false code:"no_corpus"` (run `scripts_harvest`). `game_brief{placeId?}` orientation digest (`buildBrief` over profile counts + history trend + coverage + graph top remotes; gaps degrade to caveats) |
| Phase-1 additives | `executor_execute{diff}`, `scripts_search_corpus{mode}`, `script_decompile` fallback, `instance_tree{shape}` | `executor_execute{diff:true}` snapshots before/after (same internal path as `snapshot_take`) and returns `diff:{beforeId,afterId,changeCount,changes}` (snapshot failure -> `diff:{error}` with the execute result intact; preflight block still wins first; absent/false = byte-identical). `scripts_search_corpus{mode:"semantic"}` runs TF-IDF `searchSemantic` (hits carry `score`/`matchedTerms`). `script_decompile` bytecode-constants fallback when decompile errors and `getscriptbytecode` is scanned (returns `source:null` + `fallback:{kind:"bytecode-constants",version,constants<=200,note}`, never fabricated source; fallback failure adds `fallbackError` to the original error shape). `instance_tree{shape:"compact"}` returns the `compactTree` digest; additive `shape:"compact-path"` additionally preserves each node's source path as `p` |
| COVERAGE | `remote_shadow_start`, `remote_shadow_stop`, `remote_shadow_events`, `remote_shadow_query`, `scripts_harvest`, `coverage_report` | Hook-free shadow taps into `RemoteShadowStore`; bulk harvest ingests profiles; coverage matrix |
| fix18 gated loader jobs | `drawing_create`, `drawing_update`, `drawing_remove`, `drawing_list` (Drawing.new); `ws_connect`, `ws_send`, `ws_poll`, `ws_close` (WebSocket.connect/new); `getconnections`; `search_gc` (getgc); `saveinstance_export`; `telemetry` | Dispatch loader jobs of the same names (`search_gc` = loader `gc_scan` alias); caps/probes in `src/probe/requirements.ts` |
| fix18 mutation + undo | `instance_set_properties`, `instance_create`, `instance_destroy`, `instance_undo` | Server `UndoLedger` records successful mutations. The loader captures before-values client-side (`before` map + per-property `properties[k].before`, read before each write) and the tools layer records them, so `instance_undo` restores prior values (caveat only when a run returns no before-values); destroy-undo recreates className+parent+Name best-effort, no children |
| FIX-8 remote fire | `remote_fire` | Loader `remote_fire` job: `FireServer` on a RemoteEvent/UnreliableRemoteEvent, or `InvokeServer` with `invoke:true` on a RemoteFunction (args in serializer form, loader-deserialized). With `eventId`, path/args replay from the stored `RemoteShadowStore` event (explicit `path`/`args`/`invoke` override). A yielding invoke returns `timedOut`/`pending` honestly (Luau cannot cancel the invoke thread) |
| FIX-8 watchers | `watch_start`, `watch_stop`, `watch_events`, `watch_list` | Server-side `WatcherEngine` (DI in `src/server.ts`): kind server-side, listed pre-connect. Polls loader jobs on an interval — `property_change{path,property}`, `predicate{code}`, `remote_activity{path?}` — baseline first poll, then change/sample events; consecutive poll errors collapse into one counted `error` event. `watch_start` refuses with `no_client` when no executor is connected; later poll errors surface as watcher events |
| FIX-8 async jobs | `job_start`, `job_status`, `job_cancel`, `client_alias` | Server-side `JobRegistry` wraps bridge `submitJob` fire-and-forget: `job_start{kind,payload?,client?,timeoutMs?,steps?,stopOnError?,delayMs?}` (`steps`: <=20 sequential `{kind,payload?,clientKey?}` steps; `delayMs` 0..600000 schedules launch) returns `{jobId,status}`; `job_status` returns the record incl. `steps`/`scheduledFor`/`delayMs`; kind is a loader job kind passed through verbatim. `job_cancel` is **abandon-only**: it marks the record cancelled and ignores late settlement — the bridge promise is not aborted and the Luau thread may still run to completion client-side. `client_alias{client,alias}` sets/clears (`alias:null`) a unique in-memory client alias (`alias_in_use`/`invalid_alias`/`unknown_client`); later routing resolves exact key > alias > raw executor name |
| Status metrics | `executor_status` | Additive `metrics` field (bridge `clientStatus().metrics` / `Bridge.metrics()` snapshot: jobs/polls/delivery/bytes/sessions counters) alongside the nested `bridge` status |
| FIX-8 corpus | `scripts_search_corpus` (+ `scripts_harvest` sink) | Persistent `ScriptCorpus` on a VFS rooted at `.roblox-mcp/corpus` (DI in `src/server.ts`). `scripts_harvest` stores every decompiled source via the corpus `put` sink (summary gains `storedSources`/`storeErrors`); `scripts_search_corpus{query,placeId?,limit?,mode?}` substring-searches stored sources by default (line hits with snippets), or TF-IDF semantic search with `mode:"semantic"` (hits incl. `score`/`matchedTerms`) |
| FIX-8 saveinstance retrieve | `saveinstance_retrieve` | Read-only locate of executor saveinstance exports (candidateDirs arg → `ROBLOX_MCP_SAVEINSTANCE_DIRS` env → derived Frost/Solara workspace folders), newest match copied into the exports VFS (`exports/[placeId/]<file>` under `.roblox-mcp/`); source never modified. Returns `{found, searchedDirs, storedPath, size, sha256}`; not-found honestly lists `searchedDirs` and stores nothing |
| Saveinstance bytecode extract | `saveinstance_bytecode_extract` | Host-only extraction of embedded `roblox-mcp-bc-b64/v1` bytecode from a binary `.rbxl`/`.rbxm` (exportId/sourcePath/storedPath correlation, no client needed); verifies length+md5 per entry (corrupt entries counted in `summary.verifyFailed`, never emitted), dual-mode uncompressed+LZ4 walk, writes one verified `.luac` sidecar per unique hash under `exports/bytecode/<stem>/`; XML artifacts fail typed `unsupported_format` |
| Clipboard (bridge route) | — (polyfill/loader) | `setclipboard`/`getclipboard`/`setrbxclipboard` are tier-B available via the bridge `POST|GET /clipboard` route (host clipboard exec on win32/macOS/Linux; 256KB cap). The Lua pack installs them bridge-backed only when the native function is missing. Clipboard is **not** a screenshot API: it never enables the executor `screenshot` tool |
| fix18 host/projection | `host_close_roblox` (graceful CloseMainWindow + bounded wait, never force-kills), `world_to_screen` (server-side, see below) | `world_to_screen{position:[x,y,z], camera?, viewport:{w,h}, fovY}`: pure projection from a serialized CFrame camera (`components`/`matrixRows`/look+right+up or a `game_info` camera); with no `camera` it fetches `game_info` first |
| Round2 server-side | `remote_schema`, `screenshot_diff`, `profile_prune` | `remote_schema` merges the stored `RemoteShadowStore` events into per-remote argument schemas (observed types/arity); `screenshot_diff` is a pure PNG pixel diff (color types 0/2/3/6, 8-bit) returning `changedPixels`/`regions`/optional diff PNG; `profile_prune` trims the `GameProfileStore` by `maxProfiles`/`maxAgeMs` and reports `removed[]`. None dispatch a client job |
| Round2 host | `autoexec_install` | win32-only: installs `roblox/loader.lua` into an executor autoexec folder (`dir` arg, or `detectAutoexecTargets` discovery) so the loader re-runs on every attach. Requires `confirmed: true` (`confirmation_required` otherwise); an existing loader is backed up first (`backupPath`) |
| Round2 loader jobs | `fpscap_get`, `fpscap_set`, `thread_identity_get`, `thread_identity_set`, `actors_list`, `metatable_inspect`, `hidden_props`, `signal_extras`, `teleport_queue_read`, `teleport_queue_clear`, `script_provenance`, `status_pill` | Thin loader jobs with capability gates aligned to the loader's `round2GatedFn` names (`getfpscap`/`setfpscap`, `getthreadidentity`/`setthreadidentity`, `getactors`, `getrawmetatable`, `gethiddenproperty`, `getteleportqueue`/`clearteleportqueue`, `getcallingscript`). `signal_extras` (extra signal helpers) and `status_pill` (pure Luau overlay) carry no gate |
| Round2 bundle | `game_dump` | One client-job bundle: live sections (`gameInfo`, `histogram`, `services`, `remotes`) + optional bounded harvest (`HARVEST_CAP` scripts) + stored profile report + coverage. Live parts degrade to `caveats[]` when the client is unavailable — caveats are honest gaps, not silent failures |
| Meta | `executor_selftest`, `executor_tools_status`, `tool_search` | `tool_search{query}` searches registered names+descriptions and returns matches with enabled state/kind — use it to navigate the surface without listing every tool |
| Join | `roblox_join_server` (+ optional `shareLink`) | `shareLink` is resolved via `resolveJoinInput`: opaque `roblox.com/share?code=…` codes pass verbatim with their researched `verified` flag (placeId is never derived from an opaque code) |
| Round3 web | `roblox_charts`, `asset_info` | Unauthenticated Roblox web API (`src/host/robloxWeb.ts` `getCharts`/`assetInfo`), no client needed: explore-sort charts/discovery rows, and public asset/product info by `assetId` (or `placeId`) |
| Round3 compat | `executor_compat` | Server-side lookup over the local researched executor dataset (`src/host/executorCompat.ts`): no args = summary+full list, `name` = one entry (case-insensitive), `capability` = substring search over features/apiGroups |
| Round3 broadcast | `executor_execute{broadcast}`, `remote_fire{broadcast}` | Additive only: `broadcast:true` dispatches via bridge `submitJobMulti` and returns settled per-client `{ok,broadcast:true,kind,count,results}`; absent/false keeps the targeted path byte-identical |
| Round3 video | `host_video_capture` | win32-only bounded PrintWindow PNG frame series (`src/host/screenshot.ts` `captureVideo`, clamped duration/fps/maxFrames) returned as JSON text `{frames:[{dataBase64,width,height}],frameCount,fps,durationMs,truncated}` — not multi-image content blocks |
| Round3 cache | `instance_tree`, `snapshot_take` | `ResultCache` wrap with exported TTL consts `TREE_CACHE_TTL_MS` (10s) / `SNAPSHOT_CACHE_TTL_MS` (30s); hits carry `cache:"hit"` and skip the bridge; successful mutations (`instance_set_properties`/`create`/`destroy`), `instance_undo`, and teleport/server-hop clear the tree/snapshot cache |
| Phase-2 wiring | `remote_fire{verify}`, `flow_recorder`, `api_lookup`, `bookmark`, `executor_execute` enrichment, `scripts_harvest{incremental}` | `remote_fire{verify:true}` snapshots before/after (same internal snapshot path as `executor_execute{diff}`) and adds `verify:{accepted,summary,beforeId,afterId}` (snapshot failure -> `verify:{error}`, fire result preserved; absent/false = byte-identical). `flow_recorder{action:"start"\|"stop"\|"events"\|"summary",limit?,clear?,timeoutMs?,client?}` drives loader `flow_start`/`flow_stop`/`flow_events` (`events` attaches a `summarizeFlow` digest as `summary`; `summary` fetches with `clear:false` and returns no raw events beyond steps); ungated client-job like `status_pill` (loader soft-fails without hooks). `api_lookup{action:"class"\|"member"\|"search",className?,member?,query?,limit?}` is server-side over the curated API catalog; a miss returns `ok:true result:null` + top-5 search suggestions. `bookmark{action:"save"\|"list"\|"goto"\|"delete",name?,timeoutMs?,client?}` dispatches loader `bookmark_<action>` jobs (ungated like `status_pill`). `executor_execute` always carries `elapsedMs` (main dispatch), adds `errorHint:{category,hint}` on matched errors, and `enrich:true` adds `memoryDeltaKb` from `gcinfo()` jobs before/after when `gcinfo` is scanned (failures omit the field with `enrichNote`). `scripts_harvest{incremental:true}` passes through to harvest hash-skip mode (unchanged scripts skip store/analyze/ingest; manifest `entries` always recorded) |
| Phase-3 wiring | `executor_execute{rollback}`, `ui_text`, `reference_graph{function,callers}`, `flow_recorder{replay}`, `scripts_search_corpus{constants}`, `dead_remotes` | `executor_execute{rollback:true}` snapshots before/after (same internal path as `diff`), diffs, then reverts: added instances destroyed deepest-first via `instance_destroy` (only paths strictly under the snapshot root, cap 100), changed scalar props (string/number/boolean before-values) restored via `instance_set_properties`; revert is attempted even when execute errored (partial changes), per-item failures collect in `rollback.errors`, and the result is `{...executeResult, rollback:{reverted:{destroyed,restored,skipped},errors,diff:{changeCount,beforeId,afterId}}}` (snapshot/diff failures -> `rollback:{error}`, execute result preserved; absent/false = byte-identical). `ui_text{limit?,includeHidden?,timeoutMs?,client?}` dispatches the loader `ui_text` job via `submitTargeted` (ungated client-job mirroring `status_pill`). `reference_graph{action:"function"\|"callers",name}` builds the corpus call graph (`buildCallGraph`) and returns `queryFunction` defs/callers or `callersOf` (same typed `no_corpus` error when empty). `flow_recorder{action:"replay",execute?,limit?}` fetches `flow_events` and attaches `replay:{code,steps,skipped,notes}` from `toReplayCode`; `execute:true` runs the code through the executor execute path including the destructive-pattern preflight (block -> typed `preflight_blocked`, nothing executed). `scripts_search_corpus{mode:"constants"}` runs `corpus.searchConstants` (hits carry `score`/`matchedConstants`; missing impl -> typed `constants_unavailable`). `dead_remotes{placeId}` is server-side: profile-inventoried remotes minus corpus-referenced names (reference graph, best-effort) minus shadow-seen names when the shadow store is reachable (else omitted with a caveat), via `findDeadRemotes` |
| API guard + remote templates + causal verify + heap strings | `executor_execute`/`executor_compile` `apiWarnings`, `remote_template`, `remote_fire{causal}`, `heap_strings` | `guardApiUsage` (catalog API-typo guard) runs over `code` on execute/compile results additively as `apiWarnings`, included only when non-empty (preflight block/warn unchanged). `remote_template{remote?,method?,limit?}` is server-side: groups the last 500 `RemoteShadowStore` events by remote+method (method derived from `remoteClass`) via `buildRemoteTemplates`; `remote` given -> `findTemplate` result incl. ready-to-paste `fireCode`, miss -> `ok:false code:"template_not_found"` + `availableRemotes` (cap 20); no traffic -> `code:"no_traffic"` with guidance. `remote_fire{verify:true,causal:true,causalWindowMs?}` (causal ignored without verify) records the shadow seq watermark before firing, waits `causalWindowMs` (default 1500, clamp 250..5000), then correlates post-watermark events into `verify.causal`: epoch-ms timestamps use `correlateResponses` (`mode:"timestamp"`), otherwise sequence-order candidates with `deltaMs:null` (`mode:"sequence"`, noted — shadow `gameTime` is `os.clock` seconds); failures degrade to `verify.causal:{error}`. `heap_strings{query?,limit?,maxScan?,timeoutMs?,client?}` dispatches the loader `heap_strings` job (getgc-gated like `search_gc`, `probe.getgc_typeof`) |
| FIX-15 attachment + listing + grep + watch | `bridge_attach`, `wait_for_client`, `network_list`, `network_fire`, `script_grep`, `registry_table`, `connections_of`, `upvalues`, `remote_watch`, `job_poll` | Four server-side tools listed pre-connect (`bridge_attach` reports explicit attachment/heartbeat state; `wait_for_client` long-polls a ready attached client with a typed `wait_timeout`; `remote_watch` wraps the watcher engine as `remote_activity`; `job_poll` mirrors `job_status` incl. `wait` clamping). Six loader-backed client-jobs stay gated: `network_list` aliases `remote_list` entries (`{name,remotePath,class}`), `network_fire` canonicalizes `path`/`remotePath`/`name`, `script_grep` searches live bytecode for `query`/`pattern`/`text` with `roots`/`root` scoping + `excludePlayersCharacters`, `registry_table` resolves a `registry_find` index/key/handle to a stable safe handle (inspection never invokes members without `invoke:true`), `connections_of`/`upvalues` serialize signal/upvalue graphs. List results carry `totalCount`/`truncated` and accept tools-side projections (`fields`, `summaryOnly`, `maxChars`) without silent caps. `remote_events` feeds the shadow store so `remote_schema` learns direction-aware arg shapes |
| AI-assistance discovery + inspection | `screen_to_world`, `module_dump`, `modules_list`, `gui_buttons`, `nil_instances`, `gethui_tree`, `mouse_move`, `mouse_button`, `players_snapshot`, `workspace_raycast`, `function_info`, `function_constants`, `function_protos` | Typed wrappers over loader handlers: server-side inverse projection; module/GUI/nil/gethui enumeration; mouse move/button split out of combined `click`; one-call players/raycast reads; debug-family function inspection addressed by minted `functionHandle` (additive fields in the per-tool table notes below). Gates per tool in the table below |
| AI-assistance dev loop | `genv_get`, `genv_set`, `script_session_start`, `script_session_stop`, `script_session_list`, `hook_inventory` | Typed `getgenv` access (loader-internal keys refused loader-side) + long-lived session runner (only `script_session_start` is `loadstring`-gated, like `executor_compile`; `script_session_stop`/`script_session_list` are scan-exists/ungated so stopping always works; spawn-and-return-immediately, replace-on-restart with `replaced:true`, cooperative stop) + reporting-only hook inventory (MCP-owned hooks plus opt-in `getgenv().__ROBLOX_MCP_HOOKS__` entries). No generic hook-install tool exists — mutation stays AI-authored Lua via `executor_execute`/sessions |
| Epic2 Audit-A tools | `http_request`, `file_read`, `file_write`, `file_list`, `firesignal`, `fireclickdetector`, `fireproximityprompt`, `firetouchinterest`, `replicatesignal`, `teleport_queue_write`, `clipboard_read`, `clipboard_write`, `crypt_op`, `getinstances`, `getloadedmodules`, `getrunnablescripts`, `compareinstances`, `identifyexecutor` | Three server-side host-VFS tools (`file_read`/`file_write`/`file_list`, no caps/probes, listed at startup) plus fifteen capability-gated client jobs (job kind == tool name). Gates (any-of within each group, from `src/probe/requirements.ts`): `http_request` needs `request`/`http_request`/`syn.request` scanned — there is **no** `http.request` alternative (the loader also tries `syn.http_request` and the bridge polyfill `request`) — plus `probe.http_bridge_health`. The fire family (`firesignal`, `fireclickdetector`, `fireproximityprompt`, `firetouchinterest`, `replicatesignal`) each gate on their same-name executor function plus `probe.fire_events_presence`; they are mutating client actions. `teleport_queue_write` gates `queue_on_teleport` (loader also tries `queueonteleport`/`syn.queue_on_teleport`). `clipboard_write` gates `setclipboard`; `clipboard_read` gates `getclipboard`/`setclipboard`. `crypt_op` gates any of `crypt.encrypt`/`crypt.decrypt`/`crypt.hash`/`crypt.base64encode`/`lz4compress`, with `probe.crypt_roundtrip`/`probe.crypt_hash`/`probe.crypt_base64`/`probe.lz4_roundtrip`. `getinstances`/`getloadedmodules` gate on their same-name functions plus `probe.throttled_enumeration_presence`; `getrunnablescripts` gates on `getrunnablescripts`. `compareinstances` gates `compareinstances` plus `probe.cloneref_compareinstances`; `identifyexecutor` gates `identifyexecutor` plus `probe.executor_identity` |

### MCP resources

Registered via the SDK's `registerResource`/`ResourceTemplate` API
(verified in `@modelcontextprotocol/sdk`'s `server/mcp.d.ts`):

- `roblox://place/{placeId}` — stored GameProfile JSON, or a 404-ish
  `{ok:false, code:"not_found", …}` JSON body when none is stored.
- `roblox://library/{name}` — saved script-library source (404-ish JSON when missing).
- `roblox://clients` — connected bridge clients + status JSON.
- `roblox://remotes/{placeId}` — stored GameProfile remote inventory
  (`inventories.remotes`) JSON, or a 404-ish `{ok:false, code:"not_found", …}` body.
- `roblox://scripts/{placeId}` — script-corpus metadata list for a place (`corpus.list`, metadata only) JSON.
- `roblox://tools` — dynamic tools-status JSON (per-tool enabled state/reasons, probe summaries).
- `roblox://cookbook` — cookbook recipes JSON (`{COOKBOOK}` index/entries: ids, titles, when-to-use, tools, Luau snippets, notes).

### MCP prompts

Registered with the SDK's `registerPrompt` (guarded: skipped if the server
object has no `registerPrompt`, e.g. test fakes). Both take an optional
`placeId` and return a single user message describing a guided tool sequence:

- `analyze-game` — `executor_selftest` → `executor_capabilities` →
  `executor_tools_status` → `game_info` → `scripts_harvest` →
  `game_profile_report` + `coverage_report`, surfacing any gate block instead
  of improvising calls.
- `dump-game` — one `game_dump` bundle
  (`include:{harvest,profile,report,coverage}`), report every `caveats[]`
  entry verbatim, and fall back to `scripts_harvest` when no profile is stored.
- `cookbook` — optional `id` arg: one `COOKBOOK` recipe's full text (title,
  when-to-use, tools, Luau snippet, notes); no id returns the recipe index list.

### Durability (`state.json`)

Server state survives restarts through `DurabilityStore`
(`src/multi/durability.ts`), a debounced atomic snapshot at
`.roblox-mcp/state.json`:

- **Covered:** watcher specs (restored **stopped**, never auto-resumed), finished
  `JobRegistry` records, capped `RemoteShadowStore` events, and the bridge log
  buffer (via the `exportLogs`/`restoreLogs` seam).
- **When:** `WatcherEngine`/`JobRegistry`/`RemoteShadowStore` schedule a
  snapshot from their `onChange` hooks; the server flushes once more on
  shutdown.
- **On startup:** `restore()` feeds each section back through its module
  restore; a corrupt/missing file just starts fresh with a logged warning and
  never blocks boot. `executor_status.durability` reports
  `{savedAt, restored, filePath}` so you can see whether state was recovered.

The bridge wire protocol is version `"14"` (`BRIDGE_PROTOCOL_VERSION` in
`src/bridge.ts`, `PROTOCOL_VERSION` in `roblox/loader.lua`): both sides send
`x-roblox-mcp-protocol` and the bridge echoes it on poll responses. A mismatch
is **warn-once and advisory only** — it marks the session `protocolStale`
(surfaced additively in `executor_status` and the scan report's
`raw.protocolStale`) but never rejects a request. If the bridge reports a
*strictly newer* numeric version, the loader fetches `/loader.lua` once per
version and hot-swaps itself (a one-shot self-update; older bridges never
trigger a downgrade). Stale loaders that cannot self-update must be pasted in
again.

### `executor_execute` preflight

`executor_execute` accepts `preflight_: "warn"` (default) | `"block"` |
`"off"` (`preflight` alias also accepted). Before dispatch it statically
scans the code for documented destructive patterns (`game:Destroy`,
`os.exit(`, `loadstring` of a remote URL or `HttpGet`, service `:Remove()`,
mass `GetDescendants()` Destroy/Remove, `:Kick(`/`:Ban(`, `:Shutdown(`):
`block` refuses before dispatch with `{code:"preflight_blocked", patterns}`;
`warn` dispatches and adds a `preflightWarnings` field when patterns match;
`off` skips the scan. This is a static heuristic, not a sandbox.

| Tool | Purpose | Key args | Gate |
| --- | --- | --- | --- |
| `executor_capabilities` | Dispatch a scan job; cache + return the present/missing capability matrix | `timeoutMs` | — (this *is* the scan) |
| `executor_execute` | Execute arbitrary Luau in the client via the loader; `diff:true` adds before/after snapshots + `diff:{beforeId,afterId,changeCount,changes}`; `rollback:true` snapshots/diffs then reverts added instances (destroy, deepest-first, under snapshot root) + changed scalar props (restore), attempted even on execute error, returning `rollback:{reverted,errors,diff:{changeCount,beforeId,afterId}}`; result always carries `elapsedMs`, matched errors add `errorHint`, `enrich:true` adds `memoryDeltaKb` via `gcinfo()` when scanned; additive `apiWarnings` (catalog API-typo guard over `code`) included only when non-empty | `code` (required), `timeoutMs`, `diff?`, `rollback?`, `enrich?` | — |
| `executor_compile` | Compile-check Luau via the loader `compile` job (soft verdict `{compiled,error?}`, code never runs); additive `apiWarnings` only when non-empty | `code` (required), `timeoutMs` | `loadstring` |
| `executor_status` | Bridge/client status + cached capability summary + recent logs (no dispatch) | — | — |
| `instance_tree` | Bounded instance tree from a root/path; `shape:"compact"` returns the `compactTree` digest | `root`, `path`, `maxDepth`, `maxChildren`, `timeoutMs`, `shape?` | scan required |
| `instance_search` | Search instances by name/class/path | `query`, `name`, `className`, `path`, `maxResults`, `timeoutMs` | scan required |
| `remote_list` | List RemoteEvents/RemoteFunctions present/observed in the game | `filter`, `limit`, `timeoutMs` | scan required |
| `remote_spy_start` | Start hooking remote calls | `filter`, `methods[]`, `timeoutMs` | `hookmetamethod` or `hookfunction` |
| `remote_spy_stop` | Stop the remote spy | `timeoutMs` | `hookmetamethod` or `hookfunction` |
| `remote_events` | Read buffered remote-spy events | `limit`, `clear`, `timeoutMs` | scan required |
| `script_list` | List scripts in the game | `filter`, `limit`, `timeoutMs` | scan required |
| `script_search` | Search scripts by query/name | `query` (required), `limit`, `timeoutMs` | scan required |
| `script_decompile` | Decompile a script; on decompile error with `getscriptbytecode` scanned, bytecode-constants fallback (`source:null` + `fallback`, never fabricated source). `functionHandle` (or `handle:"fn_..."`) decompiles that closure via executor `decompile(fn)` instead of a script instance — many executors only decompile instances, so a closure failure is the loader's typed error, never fabricated source | `script`, `name`, `instancePath`, `path`, `functionHandle`/`handle`, `offset`/`limit`, `timeoutMs` | `decompile` or `getscriptbytecode` |
| `reference_graph` | Corpus reference graph queries (`summary`/`remote`/`script`/`requires`) + call-graph queries (`function`/`callers` by function name); typed `no_corpus` when empty | `action` (required), `name?`, `path?`, `target?`, `placeId?`, `limit?` | — (server-side) |
| `game_brief` | Orientation brief from profile + history + coverage + graph (gaps -> caveats) | `placeId?` | — (server-side) |
| `ui_text` | Collect visible UI text via the loader `ui_text` job (ungated, like `status_pill`) | `limit?`, `includeHidden?`, `timeoutMs?`, `client?` | — (client-job, ungated) |
| `dead_remotes` | Profile remotes never referenced in the corpus and never seen in shadow traffic (server-side) | `placeId` (required) | — (server-side) |
| `script_beautify` | Decompile + beautify server-side (StyLua if resolved, else clean-room) | `path`, `name`, `cleanup?`, `rename?`, `timeoutMs` | `decompile` or `getscriptbytecode` |
| `bytecode_disasm` | Fetch bytecode (`script_bytecode` job) and disassemble server-side (pure-TS parser) | `path`, `name`, `maxInstructionsPerProto?`, `timeoutMs` | `getscriptbytecode` |
| `screenshot` | Capture a screenshot executor-first, with host fallback: when the scan shows a real capture API it dispatches the executor job and returns an image block plus a JSON text block (`{ok,base64,dataBase64,mimeType,width?,height?,value,source:"executor",id}`); job errors are returned as-is (never a silent host fallback once the executor path is selected). Otherwise — including no scan/client or `setclipboard`-only — it captures the foreground/first Roblox window via the host window capture (win32); source is implicit by path | `timeoutMs` | executor path needs `screenshot`/`takescreenshot`/`takesscreenshot` in scan (`setclipboard` alone never selects it) |
| `click` | Click at screen coordinates | `x`, `y` (required), `button`, `timeoutMs` | `VirtualInputManager`, `keypress`, `mouse1press`, `mouse1click`, `mousemoveabs`, or `sendevent` |
| `key_press` | Press a key | `key` (required), `timeoutMs` | `VirtualInputManager`, `keypress`, `keyclick`, or `sendevent` |
| `type_text` | Type text into the client | `text` (required), `intervalMs`, `timeoutMs` | `VirtualInputManager`, `keypress`, `keyclick`, or `sendevent` |
| `console_read` | Read client console logs buffered by the loader | `limit`, `since`, `timeoutMs` | scan required |
| `console_clear` | Clear the loader's console buffer | `timeoutMs` | scan required |
| `snapshot_take` | Take an instance-tree snapshot, cache it server-side by id | `root`, `path`, `maxDepth`, `maxChildren`, `label`, `timeoutMs` | scan required |
| `snapshot_diff` | Diff two cached snapshots (default latest vs previous); server-side only | `idA`/`fromId`/`a`, `idB`/`toId`/`b` | snapshots must exist |
| `wait_for` | Ask the loader to wait until a predicate/path condition holds | `predicate`, `path`, `condition`, `description`, `pollIntervalMs`, `timeoutMs` | scan required |
| `game_notes_save` | Save a note keyed by placeId (persisted to `./game-notes.json`, best-effort) | `placeId` (required), `gameName`, `note`/`content`/`notes`/`title` | — |
| `game_notes_get` | Get a saved note by placeId | `placeId` (required) | — |
| `game_notes_search` | Search saved notes by text | `query` (required) | — |
| `bridge_attach` | Report the bridge's explicit attachment/heartbeat state; connected vs attached clients and protocol version | — | — (server-side) |
| `wait_for_client` | Long-poll until a ready, attached client appears; typed `wait_timeout` on expiry | `timeoutMs`, `clientKey?` | — (server-side) |
| `network_list` | List remotes with logical names resolved from the live Network module; `{name,remotePath,class}`, `totalCount`/`truncated`, projections | `limit`, `fields`, `summaryOnly`, `maxChars`, `timeoutMs`, `client` | `getreg`/`getupvalues` (client-job) |
| `network_fire` | Fire/invoke a remote by `path`/`remotePath`/`name` (canonicalized to loader `remote_fire`) | `path`/`remotePath`/`name`, `args?`, `invoke?`, `timeoutMs`, `client` | scan required (client-job) |
| `script_grep` | Search live script bytecode for `query`/`pattern`/`text`; roots, per-script cap, character-duplicate exclusion, snippet + `totalCount` | `query`, `roots?`, `root?`, `caseSensitive?`, `maxMatchesPerScript?`, `excludePlayersCharacters?`, `limit`, `timeoutMs` | `getscriptbytecode` |
| `registry_table` | Resolve a `registry_find` index/key/handle to a stable safe handle; serialize the entry graph (members invoked only with `invoke:true`) | `handle`/`alias`/`index`/`key`/`keys`, `invoke?`, `action?`, `timeoutMs` | `getreg` |
| `connections_of` | Inspect signal connections (`OnClientEvent`/`Event`) with a Connect-hook fallback tap; each connection now also carries a minted `functionHandle` (`fn_...`) that feeds `function_info`/`function_protos`/`upvalues`/`script_decompile{functionHandle}` directly | `path`, `name`, `remotePath`, `signal`/`event` (`signalName` deprecated alias), `limit`, `timeoutMs` | `getconnections`/`getsignalconnections` |
| `upvalues` | Resolve a function by handle/path/name and serialize its upvalue graph (alias `get_upvalues`); `functionHandle`/`handle:"fn_..."` resolves that closure directly, and functions nested in the serialized upvalue graph carry their own `functionHandle` so they stay addressable | `functionHandle`/`handle`/`path`/`name`, `timeoutMs` | `getupvalues`/`debug.getupvalues` |
| `remote_watch` | Watcher-engine wrapper for `remote_activity` start/events/stop/list | `action`, `path?`, `intervalMs?`, `limit?` | — (server-side) |
| `job_poll` | Poll a background job (`job_status` mirror incl. `wait`, `id` alias, `not_found`) | `jobId`/`id`, `wait?`, `timeoutMs?` | — (server-side) |
| `screen_to_world` | Server-side inverse of `world_to_screen`: cast a screen pixel to a world ray (origin = camera position, normalized direction; optional `distance` adds the point along the ray). Missing camera/viewport/fovY filled from a `game_info` job (`fovY` default 70, sources reported via `cameraSource`/`viewportSource`/`fovY`/`fovSource`); typed `no_camera` when neither yields a camera | `screen`/`screenX`+`screenY` (required), `camera`/`cameraCFrame`, `viewport`, `fovY`, `distance?`, `timeoutMs` | — (server-side, like `world_to_screen`) |
| `module_dump` | `require` a ModuleScript in the client and serialize its export (`{ok,path,className,value,valueType,...}`); `require()` runs module code, so `optIn:true` is mandatory and enforced before dispatch (`timeoutMs` bounds the require wait, loader-clamped to 10s) | `path`/`name`/`script`/`target`, `optIn` (required `true`), `timeoutMs` | — (client-job, ungated) |
| `modules_list` | List ModuleScripts as `{name,className,path}`, paged via `cursor`/`nextCursor`; optional `rootPath`/`path` scopes the scan | `rootPath?`/`path?`, `limit`, `cursor?`, `timeoutMs` | — (client-job, ungated) |
| `gui_buttons` | Enumerate `GuiButton` descendants (`name`/`className`/`path`/`text`/`visible`); default root is the local PlayerGui, `path` scans another subtree; capped by `limit` (loader default 200) with `truncated` | `path?`, `limit`, `timeoutMs` | — (client-job, ungated) |
| `nil_instances` | List instances outside the DataModel, paged with `limit`/`cursor` and an optional `className` filter; the loader soft-fails `ok:false` when the API is absent | `className?`, `limit`, `cursor?`, `timeoutMs` | `getnilinstances` |
| `gethui_tree` | Bounded instance tree of the executor's hidden UI container (same depth/child/node bounds and echo fields as `instance_tree`); `root` defaults to `"gethui"` (`path` maps onto `root`) | `root?`/`path?`, `maxDepth`, `maxChildren`, `maxNodes`, `timeoutMs` | `gethui` |
| `mouse_move` | Move the mouse to screen pixels without clicking; resolution mirrors `click` (`mousemoveabs`/`mousemoverel` first, then VirtualInputManager); `relative:true` reads `x,y` as a delta | `x`, `y` (required), `relative?`, `timeoutMs` | `VirtualInputManager`, `mousemoveabs`, or `mousemoverel` |
| `mouse_button` | Press, release, or click a mouse button (split out of combined `click`); invalid `button`/`action` fail typed before dispatch | `button?` (1 \| 2), `action` (`down`\|`up`\|`click`), `timeoutMs` | `VirtualInputManager`, `mouse1press`, `mouse2press`, `mouse1click`, or `mouse2click` |
| `players_snapshot` | One-call player snapshot, capped with a `truncated` flag: name, team, character path, Head/HumanoidRootPart positions, Humanoid health/maxHealth/alive — replaces repeated `instance_tree` crawls when authoring target-selection code | `timeoutMs` | scan required (engine APIs only, ungated) |
| `workspace_raycast` | Raycast the client workspace (`origin`/`direction` travel as the Vector3 deserialize tag); returns the hit instance path, position, normal, and material, or honest `hit:false` when nothing is struck | `origin`, `direction` (required, `[x,y,z]` or `{x,y,z}`), `ignoreWater?`, `filter?` (`{instances, include/exclude}`, passed through verbatim), `timeoutMs` | scan required (engine APIs only, ungated) |
| `function_info` | `debug.getinfo`-style fields (source/short_src, linedefined, lastline, nups, nparams, isvararg, what, name) plus its `functionHandle`; same resolution args as `upvalues`; the function is never called | `functionHandle`/`handle`, `index`+`member`, `path`+`member`/`signal`, `name`, `timeoutMs` | `debug.getinfo` or `getinfo` |
| `function_constants` | Read a function's constants via `debug.getconstants`, falling back to an indexed `debug.getconstant` scan up to a cap; count and string length capped loader-side; the function is never called | same resolution args as `function_info`, `timeoutMs` | `debug.getconstants` or `debug.getconstant` |
| `function_protos` | List a function's child closures via `debug.getprotos`, each with its own minted `functionHandle` that feeds `function_info`/`upvalues`/`script_decompile{functionHandle}` | same resolution args as `function_info`, `timeoutMs` | `debug.getprotos` |
| `genv_get` | Read `getgenv()[key]` through the existing serialize tags/caps; loader-internal keys (`__ROBLOX_MCP_*`, spy state, session stop flags, teleport-queue shadow) are refused loader-side with a typed error | `key` (required), `timeoutMs` | `getgenv` (scan-exists; polyfill provides it) |
| `genv_set` | Write `getgenv()[key] = value` via the existing deserialize tags (Vector3/CFrame/Color3/Instance/...); loader-internal keys refused as above. Seed and read back your own script's config and counters here | `key` (required), `value?`, `timeoutMs` | `getgenv` (scan-exists; polyfill provides it) |
| `script_session_start` | Start a long-lived client chunk: publishes `getgenv().__ROBLOX_MCP_SESSIONS[id] = {stop=false}` before `loadstring` + `task.spawn`, returns `{id, ok}` immediately instead of blocking the job on the loop; re-using a running `id` flips the OLD flag's `stop` to `true` first (then publishes a new table) and reports `replaced:true`. Chunks must capture their flag table once and poll the captured table, so pass an explicit `id` — the minted default `session_<seq>` leaves the chunk's flag nil/unstoppable, and re-looking-up by id would chase the new table and never see the old stop | `code` (required), `id?`, `timeoutMs` | `loadstring` (like `executor_compile`; only this session tool is gated) |
| `script_session_stop` | Ask a session to stop by setting its captured flag's `stop` — cooperative (Luau threads cannot be hard-killed; the chunk must poll the captured table, as in the `long-lived-loop` cookbook recipe); reports `stopRequested` and, where `coroutine.status(thread)` is available, whether the thread still runs. No `loadstring` gate, so stopping always works | `id` (required), `timeoutMs` | scan required (ungated) |
| `script_session_list` | List sessions started via `script_session_start`: `id`, `startedAt`, `ageMs`, `running`/`stopRequested`. No `loadstring` gate | `timeoutMs` | scan required (ungated) |
| `hook_inventory` | One-glance inventory: MCP-owned hooks (remote_spy `__namecall`, flow recorder, teleport-queue shadow) plus opt-in AI entries from `getgenv().__ROBLOX_MCP_HOOKS__` (`{restore, fired}`), with spy/flow session state and a conflict warning when both `__namecall` hooks are active. Reporting only — installs/removes nothing; no generic hook-install tool exists | `timeoutMs` | scan required (engine APIs only, ungated) |

#### Function handles, sessions, and hook inventory (additive fields)

- **`connections_of[].functionHandle`** — per connection, a minted `fn_...` handle for `conn.Function`, so a handler found on a signal can be passed straight to the inspection tools below without re-resolving by path/name.
- **`search_gc[].handle` + `upvalueContains`** — function-typed GC samples carry `handle` (`fn_...`, described never called) feeding `upvalues`/`function_info`/`function_constants`/`function_protos`/`script_decompile{functionHandle}`. `upvalueContains:{key?,value?}` narrows the scan to functions whose upvalues match: executor `filtergc` when present, otherwise the loader's bounded manual scan within the existing GC caps.
- **`upvalues` nested `functionHandle`** — functions inside the serialized upvalue graph get their own `functionHandle` field, so nested closures are addressable in later calls instead of being lossy `tostring` descriptions.
- **`script_decompile{functionHandle}`** — resolves the closure and calls executor `decompile(fn)`, paged with the existing offset/limit logic. Honest failure: many executors' `decompile` only accepts script instances, so a closure failure returns the typed loader error rather than fabricated source. Handles are per-client loader state held in a bounded store: a handle minted on another client, or evicted, fails typed naming the handle — never a silent re-search.
- **Inspection gates (debug family)** — `function_info` needs `debug.getinfo`/`getinfo`, `function_constants` needs `debug.getconstants`/`debug.getconstant`, `function_protos` needs `debug.getprotos`, all resolved from the cached scan at runtime; absent -> typed missing-capability, and the function is never called by any of them. Only `script_session_start` gates on `loadstring` (like `executor_compile`); `script_session_stop`/`script_session_list` are scan-exists/ungated (no `REQUIRED` entry, always listed), so stopping/listing never needs `loadstring`; `genv_get`/`genv_set` gate on scan-exists for `getgenv` (the polyfill provides it); mouse tools gate on the input caps in their rows above.
- **`probe.hooks_liveness` (deep-only, report-only)** — runs only under `executor_selftest{deep:true}` (the behavioral tier, alongside decompile/Drawing). It hooks a loader-owned dummy Lua closure with a counting `newcclosure` wrapper that calls the retained original, verifies the original return/counter, then restores (`restorefunction(original)` first, else `hookfunction(wrapper, original)` swap-back, accepted only when the dummy demonstrably behaves originally again); `__namecall` liveness is reported as skipped when it cannot be probed on a dummy without touching game traffic. For the first release it is deliberately **not** in any `TOOL_REQUIREMENTS` probe list, so a dummy-hook failure never auto-disables `remote_spy_*`; its `cleanupNote` states exactly what was installed/restored.

### Decompile: beautify opt-ins, bytecode disassembly, and the vendor-none verdict

- **`script_beautify` `cleanup` / `rename` (both default OFF).** With neither
  set, output is byte-identical to plain beautify (layout only: StyLua when a
  binary resolves, otherwise the clean-room formatter; strings/comments are
  never rewritten). `cleanup: true` additionally strips sourced decompiler
  artifacts only (whole-line `[Source Not Accessible]` / `[bytecode]` sentinel
  lines and leading `-- decompiled by ...` provenance headers — returned as
  `cleanupApplied`). `rename: true` applies `outlineLuau` heuristic renames
  to single-binding locals only, token-level, with collision/safety skips
  (returned as `renamesApplied`; no comments are injected into the source).
  Neither opt-in guesses at state machines, `_ENV` collapse, vararg/tailcall
  rewriting, or constant re-folding — those need bytecode/CFG evidence the
  source text does not carry.
- **`bytecode_disasm`** fetches raw bytecode through the loader's existing
  `script_bytecode` job (which itself requires `getscriptbytecode` in the
  client and errors honestly when absent) and disassembles it server-side
  with our own pure-TypeScript parser (`src/analyze/bytecode.ts`,
  `disassembleBytecode`): per-proto instruction rows (opcode, operands,
  resolved constants, basic blocks, imports, evidence header), capped per
  proto by `maxInstructionsPerProto`. It is a client-job gated on
  `getscriptbytecode` specifically (`decompile` alone does not enable it),
  so it stays hidden pre-connect (89 listed, 177 registered on win32 after
  Epic2). `bytecode_constants` remains the constants-only
  view over the same job.
- **Vendor-none (no external decompiler binary is integrated).** Per
  `research/decompile-repos.json` (`integrationDecision: "Vendor none"`):
  no permissive pure JS/TS bytecode decompiler/disassembler is maintained,
  and every capable implementation is a native Rust/C#/C++/Python binary.
  We keep our own pure-TS parser and port techniques clean-room; a future,
  off-by-default, user-configured invoke-if-present path (never an
  auto-download) remains possible but is not wired.
- **LPH / Luraph honesty: detect-only.** LPH-protected scripts carry
  recognisable outer framing (`LPH!` / ASCII85 `LPH` blobs) that can be
  detected statically, but their constants are decoded lazily at runtime
  through self-rewriting VMs — there is no reliable static decryption, and
  we claim none. `decompile()` output for such scripts is whatever the
  executor returns (often still VM-shaped); `cleanup`/`rename` above only
  ever strip/rename what is provably safe in that text. `probe.decompile_quality`
  (deep selftest) scores executor decompile quality when present; it does
  not gate `bytecode_disasm` (which needs no `decompile()` at all).

## Bridge endpoints

Used by `roblox/loader.lua` ↔ `src/bridge.ts` (all on
`http://127.0.0.1:$ROBLOX_MCP_PORT`):

| Endpoint | Used by | Purpose |
| --- | --- | --- |
| `GET /poll?client_key=…` | loader | Long-poll (25s); returns the next queued job `{id, kind, payload, timeoutMs}`, or `204` on timeout |
| `POST /result` | loader | Submit `{id, ok, value?, error?, logs?}` for a job; a `scan` result also refreshes the cached capabilities |
| `POST /capabilities` | loader | Push a `CapabilityReport` `{executor?, scannedAt, present, missing, raw?}` directly |
| `GET /capabilities` | diagnostics | `{ok, capabilities}` — the cached report, or `null` before any scan |
| `GET /loader.lua` | you | Serves `roblox/loader.lua` (200, `text/x-lua`) so you can paste it straight into an executor |
| `GET /health` | diagnostics | `{ok, …clientStatus}` — connected?, last seen, pending/queued jobs, log count, scan time |
| `POST /log` | loader | Append a log line to the bridge's in-memory log buffer |
| `POST|GET /clipboard` | Lua pack clipboard polyfills (`setclipboard`/`getclipboard`/`setrbxclipboard`) | Host clipboard read/write via `src/bridge.ts` clipboard exec (win32 PowerShell `Get/Set-Clipboard`, macOS `pbpaste/pbcopy`, Linux `wl-paste/wl-copy` or `xclip`); JSON `{text}` body, 256KB cap. Write-only clipboard access never enables executor `screenshot` |

Job kinds dispatched by tools include `execute`, `scan`, `instance_tree`,
`instance_search`, `remote_list`, `remote_spy_start/stop`, `remote_events`,
`script_list`, `script_search`, `script_decompile`, `screenshot`, `click`,
`key_press`, `type_text`, `console_read/clear`, `snapshot_take`, `wait_for`.
A job that gets `{ok:false, error}` back resolves (to the tool layer) as an
error result — `submitJob` only *rejects* on timeout or bridge shutdown.

## Capability gating

`gate(required, report)` in `src/tools.ts`:

- No cached report → blocked (`noScan`), message tells you to paste the
  loader, let it poll, and call `executor_capabilities` first.
- `required` is a list of **alternatives**: at least one must appear in
  `report.present` (case-insensitive; `nil`/`undefined`/empty count as
  absent). Empty `required` means "a scan exists" is enough.
- Blocked → the tool returns the detected-present list, the missing
  requirements, executor name and scan time, and **nothing is dispatched**.

`resolveCapabilities(report)` in `src/capabilities.ts` goes further: it
resolves each canonical API in `capabilities.json` (130 canonical entries) against the raw scan
(canonical name, known aliases, and `namespace.name` forms), so e.g. a scan
reporting `syn.request` satisfies the canonical `request` entry, and it lists
which gated tools are still unmet (`missingTools`).

## Dynamic tools (AUTO-TOOLS)

177 tools are registered in total, but `tools/list` is **capability-aware**: a
tool is only advertised when the connected executor can actually run it.
This is driven by the requirements registry in `src/probe/requirements.ts`
(one `ToolRequirement` per tool: kind — server-side / host / web /
client-job / meta — platform, capability any-of groups, probe ids,
`alwaysListed`, `polyfillOk`) evaluated by the pure `evaluateTool(req, ctx)`.

### Startup phases

1. **Server boots (pessimistic list).** Before any client connects, the
   server-side, web, meta and (on win32) host tools are enabled, plus the
   ungated client-job tools (`alwaysListed`, incl. `executor_capabilities`,
   the scan trigger). The 8 capability-gated client-job tools —
   `remote_spy_start`, `remote_spy_stop`, `remote_events`,
   `script_decompile`, `screenshot`, `click`, `key_press`, `type_text` —
   plus explorer/presentation/DISCOVER/COVERAGE client-jobs, the fix18
   gated set (Drawing/WS/connections/GC/saveinstance/telemetry + mutation/
   undo), `remote_fire` (the one FIX-8 client-job) and `flow_recorder`/
   `bookmark`/`ui_text` (status_pill-mirror client-jobs) are hidden
   (89 listed on win32, 177 registered; `api_lookup`/`dead_remotes`/`remote_template` + the four FIX-15 server-side tools (`bridge_attach`/`wait_for_client`/`remote_watch`/`job_poll`) listed; the three Epic2 server-side `file_*` tools listed and the fifteen Epic2 gated client jobs hidden; `heap_strings` and the six FIX-15 loader jobs hidden; `host_close_roblox`,
   `world_to_screen`, `tool_search` and the FIX-8 server-side tools —
   `watch_*`, `job_*`, `scripts_search_corpus`, `saveinstance_retrieve` —
   are listed at startup on win32).
   Initial gating is applied
   before `connect()`, so the first `tools/list` is already accurate with no
   startup notification noise.
2. **Loader connects + scan.** The loader polls, `executor_capabilities`
   dispatches the presence scan (121-API `typeof` matrix), and the bridge
   caches the per-client report. Presence alone may enable gated tools.
3. **Presence probes, then behavioral deep probes.** A recorded probe
   **fail** disables its tool even when presence passes; a skipped/not-run
   probe does **not** disable (enabled-by-presence, with a "behavioral probe
   not run" reason in `executor_tools_status`). Behavioral probes run only
   on demand via `executor_selftest` (below).
4. **`tools/list_changed` fan-out.** Enablement is applied through the SDK's
   public `RegisteredTool.enable()/disable()` handles (captured per tool in
   `src/tools.ts`); the installed SDK (1.32.2) filters `tools/list` by
   `enabled`, rejects calls to disabled tools, and emits
   `notifications/tools/list_changed` automatically on each toggle — no
   handler overrides, no private SDK access. Clients that cache `tools/list`
   may need a reload to see newly enabled tools; `executor_status` /
   `executor_tools_status` always name the hidden tools and why. Catalog refresh on connect: the server hooks the SDK `oninitialized` callback (underlying `Server`), re-runs enablement, and explicitly emits `notifications/tools/list_changed` (`sendToolListChanged`, guarded; no-op when dynamic tools are disabled) so early-connecting clients refresh their catalog once startup enablement finishes. **Restart the session/MCP if the tool list looks stale; the server re-emits list_changed on connect.**

### Authoritative-client semantics

Enablement is computed from **one authoritative client** — the
selected/active client — never a union across clients: its platform,
capability `present` map and probe results decide the list. A tool enabled
for the authoritative client can still be called with an explicit `client`
arg, where the call-time `gate()` re-checks that specific client and returns
the actionable explanation. Host tools are win32-only; server-side, web and
meta tools need no client at all.

### The three meta tools

- **`executor_selftest`** (`client?`, `deep?`) — runs the probe suite against
  a client (default: authoritative/selected) and re-applies probe-driven
  enablement, returning the report plus the enabled/disabled diff.
  Default is presence-tier only; `deep: true` additionally allows the
  medium-risk behavioral probes (decompile, Drawing).
- **`executor_tools_status`** — no args; returns per-tool enabled state +
  reasons, the authoritative client, latest probe summary per client, and
  whether dynamic listing is on. Works with no client connected (it is how
  you see *why* the gated tools are hidden).
- **`tool_search`** (`query`, `limit?`) — keyword-searches registered tool
  names + descriptions and returns matches with current enabled state and
  requirement kind (compact-surface navigation; always listed).

### Escape hatch

`ROBLOX_MCP_DYNAMIC_TOOLS=0` restores static listing: all 177 tools are
enabled and listed regardless of scan/probes (call-time `gate()` still
applies). Use it if your MCP client mishandles `tools/list_changed`.

### Friction fixes (follow-up wiring)

- **Single-instance duplicate exit:** a second MCP server spawn (e.g. one
  per MCP client) probes the bridge port's `/health`; if another instance
  already owns it, the duplicate exits cleanly instead of dying with a
  fatal `EADDRINUSE` stack (the lockfile is advisory only — `/health`
  wins).
- **Persisted probes / schemas / shadow across restarts:** the last probe
  reports (keyed by client + scan version), learned remote schemas and
  the remote-shadow event store are saved with the server durability
  snapshot and restored on boot, so a restart does not lose probe verdicts
  or learned traffic. Stale scan versions miss naturally and re-probe.
- **`executor_capabilities` awaits probes:** after a successful scan the
  call now awaits probe completion (bounded 20s) through the shared
  probe runner's coalescing `runForClient` path and re-applies enablement
  — the same enablement re-apply `executor_selftest` performs — so gated
  tools are listed correctly immediately. On timeout it still returns the
  scan result plus `probesPending: true`; on completion it adds
  `probesSummary`. With `ROBLOX_MCP_DYNAMIC_TOOLS=0` the await is skipped
  entirely. Repeat scans stay fast: the runner's cache/coalescing returns
  the cached report immediately.
- **`job_status` wait:** `wait: true` long-polls via the job registry's
  `waitFor`, bounded by `timeoutMs` (clamped 250..30000, default 15000),
  then returns the existing record shape. Unknown job ids error as
  before (`not_found`); omitting `wait` returns immediately.
- **`executor_tools_status` `summaryOnly`:** `summaryOnly: true` returns
  only `{ok, dynamicTools, authoritativeKey, enabledCount, disabledCount,
  disabled: [names]}` plus `probesPending` / `probesSummary` when
  applicable — no per-tool reasons/clients/probes maps. Absent, the full
  shape is unchanged.
- **`scripts_harvest` `pathPrefix`:** optionally restrict a harvest to
  scripts at or under a path (boundary-aware, e.g. `game.Workspace`
  matches `game.Workspace.A` but not `game.WorkspaceX`); excluded
  listings surface as `summary.filteredOut` and the normalized prefix is
  recorded on the manifest.
- **`script_decompile` paging:** the loader returns paged slices
  `{source, totalLength, truncated, offset, nextOffset}` (effective
  slice <= 2000 chars; an empty-source decompile is a typed loader
  error). Pass `offset`/`limit` to page through large sources; follow
  `nextOffset` while `truncated` — the paging fields are also mirrored
  top-level on the tool result.
- **`instance_tree` `effectiveRoot`:** the loader reports the root
  actually walked (`effectiveRoot`, after any fallback); the tool result
  mirrors it top-level additively (including on cache hits and
  `shape: "compact"`).
- **`script_search` empty-result hint:** `script_search` matches script
  **names** only. An empty result now carries an additive `hint`
  pointing at `scripts_search_corpus` (semantic/constants, over
  harvested sources), plus `corpusCount` when the corpus list is cheaply
  available.

### Probe safety bounds (summary)

Probes are side-effect-bounded by design (catalogue: `research/auto-tools.json`): 37 probes in total — 14 presence-tier and 23 behavioral, including 8 report-only deep-liveness probes that never gate a tool:

- Presence-tier (automatic on scan): `typeof`/identity reads only —
  `getgenv`/`getrenv` type+identity (never writes a key), input/history
  wrapper presence, hooks presence (**never installs a hook**), fire*
  presence (**never fires**), `VirtualInputManager` service lookup
  (**never sends input**).
- Behavioral (opt-in): pure computation on fixed literals (crypt/base64/
  hash/lz4 round-trips, `loadstring('return 1')`), loopback `GET /health`,
  cloneref on an unparented temporary Folder, script enumeration, and —
  deep only — one read-only decompile (length measured, source discarded)
  and a 1×1 offscreen Drawing object created → hidden → removed (never
  `cleardrawcache`). Each probe runs in its own `pcall` with a per-probe
  timeout (250 ms presence … 5 s decompile) and a soft budget; a timeout/
  throw taints only that capability's probe result, never its presence entry.
- Never probed: clipboard (`setclipboard` must not be called to "test" it),
  real input injection, hook installation, `fire*` calls, external network.

### Extending the registry

Queued follow-up wirings (PRESENT / EXPLORER / DISCOVER / UNC / COVERAGE)
consume this same registry — their presence/behavioral evidence feeds
`evaluateTool` rather than inventing parallel gates. **Any new tool must add
a `TOOL_REQUIREMENTS` entry** (kind, platform, capability groups, probe ids);
an unregistered tool never toggles with enablement, so it would stay listed
forever (or, worse, look un-gated in `executor_tools_status`).

## Per-executor notes

- **HTTP is resolved at runtime.** The loader doesn't assume one function:
  it tries, in order, `request`, `http_request`, `syn.request` (and related
  forms) as reported/available in the live environment. If none exists, the
  loader cannot poll the bridge at all — see Troubleshooting.
- **Screenshot honesty:** `screenshot` routes by scan. When the scan shows
  a real in-client capture API (`screenshot`/`takescreenshot`/
  `takesscreenshot`) it dispatches the executor screenshot job and returns
  an image block plus a JSON text block; executor job errors are returned
  as-is, never a silent host fallback once that path is selected.
  Otherwise — including no scan/client, or `setclipboard`-only presence
  (writing the clipboard captures nothing) — it falls back to the host
  window capture on win32. `host_screenshot` is the real host-window
  capture (Windows) and needs no executor API. (`probe.screenshot_capture`
  is the behavioral selftest probe for the capture APIs.)
- **`decompile` is executor-dependent.** `script_decompile` needs
  `decompile` or `getscriptbytecode` in the scan.
- Executor identity in reports comes from the scan itself; the resolver only
  infers "synapse-family" from `syn.*` keys, otherwise it says `unknown`
  rather than guessing.

## Security warning

The bridge binds to `127.0.0.1` only — it is **not** reachable from the
network — but anything running on this machine can reach it. Without a token,
**any local process can POST jobs to the bridge and execute arbitrary Luau in
the connected Roblox client** (that's the `executor_execute` feature working
as designed). Treat the bridge like a local code-execution service:

- Keep `ROBLOX_MCP_TOKEN` set on shared/multitenant machines, and configure
  the loader with the same token (header `x-roblox-mcp-token`).
- Don't run the server longer than you need it, and only run executors/loaders
  you trust — the loader runs inside your Roblox client with your executor's
  full privileges.

## Troubleshooting

- **"No capability scan cached yet" / gated tools blocked** — the loader
  hasn't scanned (or hasn't run). Paste the loader (fetch
  `GET /loader.lua` from the bridge or open `roblox/loader.lua`), run it in
  the executor so it starts polling, then call `executor_capabilities` first.
  `executor_status` shows whether a client is connected and when it last
  scanned.
- **Port already in use** — something else (often a second server instance)
  holds `ROBLOX_MCP_PORT` (default 8787). Stop it, or set a different
  `ROBLOX_MCP_PORT` for the server **and** update `BRIDGE_URL` in the loader
  to match.
- **401 / token mismatch** — `ROBLOX_MCP_TOKEN` is set on the server but the
  loader isn't sending the same `x-roblox-mcp-token` header (or vice versa).
  Make both sides agree, or unset the token on both for local-only use.
- **Loader not polling / jobs time out** — the executor probably exposes no
  HTTP function. The loader resolves `request` / `http_request` /
  `syn.request` at runtime; if none is present it cannot reach the bridge.
  Use an executor that exposes one of those, and check the client is connected
  via `executor_status` / `GET /health`. Also confirm `BRIDGE_URL` in the
  loader matches the server's port.
- **`loader.lua` behavior depends on your executor** — the loader's job
  handlers are covered by the static test suite (`test/loader-*-static.test.ts`),
  but live behavior varies per executor. If it errors on load, please report
  the exact executor error. The Node side (bridge, tools, resolver) *is*
  covered by the smoke tests below.

### Known live bugs (found against a real executor, now fixed)

These three were diagnosed live — each is a distinct root cause, and they
masked each other. If you see their symptoms on an older build, upgrade.

#### a. Empty Luau `Headers` table breaks bodyless requests (`/poll` never arrives)

- **Root cause:** the loader's HTTP helper omitted the `Headers` field when it
  was empty, but Solara's `request()` JSON-encodes its options table; an empty
  Luau table encodes as `[]`, and the executor rejected it with
  *"Can't parse JSON"* **before any network traffic**.
- **Symptom:** requests *with* a `Content-Type` header (scan POSTs, job
  `execute` POSTs) worked, but the bodyless `GET /poll` never reached the
  bridge — jobs sat `queued` and timed out, looking exactly like a dead
  loader/exporter.
- **Fix:** the loader always sends a `Headers` table (never omits it, never
  leaves it empty) on every request.

#### b. Bridge `/poll` waiter hang (executor `request()` blocks forever)

- **Root cause:** the bridge cleared its long-poll waiter from
  `req.on("close")`, which fires immediately for a bodyless `GET`, and then
  returned **without ever ending the response**. Solara's `request()` has no
  timeout, so the loader's poll hung forever and no job was ever delivered.
- **Symptom:** loader loaded, bridge healthy, `/capabilities` could even be
  pushed — but no job (`execute`/`scan`) was ever picked up; every tool call
  timed out.
- **Fix:** the waiter now resolves from `res.on("close")` with an identity
  guard (only the currently-registered waiter may finish), plus a `POLL_MS`
  deadline of 10 s. **Every** poll response now always ends — with the job,
  or `204` on timeout — so the loader simply re-polls.

#### c. Zombie loader instances on reload

- **Root cause:** reloading the loader used to clear the `getgenv` guard (or
  run a second copy), abandoning the previous instance: its poll loop and
  log posters kept running alongside the new one, racing for jobs and
  double-posting logs.
- **Symptom:** duplicate/erratic job handling and log spam after a reload.
- **Fix / correct reload procedure:** a freshly loaded loader now
  **auto-deactivates the previous `STATE` on load (takeover)** — stale poll
  loops and log posters from the old instance then skip work and exit.
  To stop a loader cleanly without reloading, send a **shutdown job**
  (bridge job kind `"shutdown"`), or simply restart the game/executor
  session.
  > ⚠️ **Do NOT clear the `getgenv` guard keys manually** to force a reload.
  > That is exactly what created the zombies: the old instance's closures
  > survive, its loop keeps polling, and nothing deactivated it. Just paste
  > and run the new loader (takeover), send the `shutdown` job, or restart
  > the session.

### Identity, debug logs, and gated-tool notes

- **`client_key`:** the loader now computes a client key once at load —
  `identifyexecutor()` if present, else `"unknown"` — and sends it on every
  poll/log/result/capabilities request. `executor_status` displays it
  (`clientKey`, also under `bridge`), so you can tell *which* executor
  instance is connected. It is never fabricated server-side.
  **Suffix semantics:** each loader load appends `#NNNN` (4 digits from
  `math.random` seeded by `os.time()+os.clock()`), so two loader instances
  on the same executor — or a reconnect — get distinct client keys
  (`Solara#1234`; `#` is percent-encoded on the wire). Displays may split on
  `#` to show just the executor name, and per-call `client` routing accepts
  either the full suffixed key or the bare base name when unambiguous.
  **Loader reload:** just paste/run the new loader — it auto-deactivates
  the previous instance (takeover). Never clear the `getgenv` guard keys
  manually (that is what created zombie loaders; see the known-bugs note).
- **Bridge debug logs:** run the server with `ROBLOX_MCP_DEBUG=1` to get
  poll/job lifecycle logs on stderr — the first thing to check when a poll
  hangs or a job times out.
- **`remote_spy` gate:** `remote_spy_start/stop` require `hookmetamethod` or
  `hookfunction` from the cached scan. Executors without hooks (e.g. Solara)
  will gate-block with an explanatory error — that is expected, not a bug.
  Use `snapshot_take` + `snapshot_diff` (or `remote_list`/`wait_for`) as the
  alternative way to observe what changed.
- **Screenshot gate:** `screenshot` is executor-first with host fallback:
  scanned capture API -> executor job (image + JSON blocks; job errors
  returned as-is, no silent fallback); unscanned (no scan/client or
  `setclipboard`-only) -> host window capture on win32. `setclipboard`
  alone never selects the executor path. See *Per-executor notes* above.

### End-to-end smoke check

After `npm run build`, start the server (`npm start`), paste
`roblox/loader.lua` into your executor, then from your MCP client run
`executor_status` → `executor_capabilities` →
`executor_execute` (`return {sum=1+1, ok=true}`). The bridge health endpoint
(`GET http://127.0.0.1:8787/health`) confirms the server is listening before
any client connects.

## Generated data

- `capabilities.json` — generated registry consumed by
  `src/capabilities.ts` (`loadRegistry` / `DEFAULT_REGISTRY`): canonical
  executor API names, aliases, namespaces, signatures, probes, fallbacks.

## Development

```bash
npm install
npm run build        # tsc → dist/
npm test             # build + full node:test suite (test/)
```

`npm test` runs `npm run build && node --experimental-strip-types --test "test/**/*.test.ts"`
(Node 22+ type-stripping executes the erasable-syntax-only test files directly
against the built `dist/`). CI (`.github/workflows/ci.yml`, Node 22/24 matrix)
runs the same on `windows-latest` — matching the win32-only host support —
with no live Roblox client needed (host exec is mocked; the symlink test
self-skips where symlinks are restricted).

`test/smoke.test.ts` covers: fake-Luau bridge round-trip (`submitJob` →
poll → `/result` resolves the value), the `{ok:false,error}` path,
capabilities ingest via `POST/GET /capabilities` + `gate()` block/pass,
`GET /loader.lua` serving `BRIDGE_URL`, the `resolveCapabilities` resolver
(present when `dist/capabilities.js` is built), and stdio `tools/list`
returning the dynamic startup set (89 on win32, derived from
`dist/probe/requirements.js` `evaluateTool` no-client context) by default
and all 177 registered tools with `ROBLOX_MCP_DYNAMIC_TOOLS=0`. Bridges/
children are always stopped, on ephemeral free ports.
