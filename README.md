<div align="center">

<img src="assets/banner.svg" alt="Roblox-MCP — schematic of a terminal bridged to a voxel game world" width="100%">

# Roblox-MCP

### Attach your AI to the live game — build cheats on your executor.

Built for Roblox script and cheat developers who run executors. Paste the loader once and
your AI client (Claude, Cursor, VS Code…) **scans what your executor really exposes,
decompiles and searches every script in the live game, learns remotes instead of guessing
arguments, and iterates on cheats with execute, diff, and rollback** — no copy of the place
needed. Want the whole map in Studio too? Optional `saveinstance_export` - the best
offline copy we have measured (100% of 153,622 instances, 99.91% bytecode recovery) -
writes a Studio-openable `.rbxl` with scripts included, bytecode-backed where decompile fails.
140 registered tools (77 listed, 63 gated until a scan proves the API exists) that refuse
to guess: if it wasn't in the scan, it isn't called.

[![CI](https://github.com/Code-Leafy/Roblox-MCP/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Code-Leafy/Roblox-MCP/actions/workflows/ci.yml)
[![CodeQL](https://github.com/Code-Leafy/Roblox-MCP/actions/workflows/codeql.yml/badge.svg?branch=main)](https://github.com/Code-Leafy/Roblox-MCP/actions/workflows/codeql.yml)
[![Release](https://img.shields.io/github/v/release/Code-Leafy/Roblox-MCP?label=release)](https://github.com/Code-Leafy/Roblox-MCP/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node](https://img.shields.io/badge/Node-%E2%89%A520-green?logo=node.js)](https://nodejs.org)
[![Downloads](https://img.shields.io/github/downloads/Code-Leafy/Roblox-MCP/total?label=downloads)](https://github.com/Code-Leafy/Roblox-MCP/releases)

**140 tools · 77 listed · 63 gated · protocol v14 · 7 resources · 3 prompts · loopback-only · no guessed calls · 1,300+ tests**

[**AI setup prompt**](#dont-want-to-set-it-up-yourself-give-this-prompt-to-your-ai) · [**Quickstart**](#quickstart) · [**What you can do**](#what-you-can-do) · [**Optional: copy the whole game**](#optional-copy-the-whole-game) · [**All 140 tools**](#all-140-tools) · [**Beginner Tutorial**](docs/TUTORIAL.md) · [**User Guide**](docs/GUIDE.md) · [**Full reference**](docs/reference.md)

</div>

## Don't want to set it up yourself? Give this prompt to your AI

Copy-paste this to your AI — it does the rest.

<details>
<summary><b>📋 Click to expand: the full copy-paste prompt for your AI</b></summary>

```
You are setting up Roblox-MCP for me on this Windows PC. Do the work yourself
step by step instead of only explaining — ask me only if a choice is ambiguous
or a dialog needs my click.

1) GET ROBLOX-MCP AND RUN START.BAT — Download the newest
`roblox-mcp-vX.Y.Z.zip` from
https://github.com/Code-Leafy/Roblox-MCP/releases and unzip the whole zip
to a clear folder (e.g. `%USERPROFILE%\Roblox-MCP`); or `git clone` the
repo there if git is available. Then run `START.bat` in that folder and
wait for SERVER RUNNING. On a clean Windows machine START.bat installs
Node LTS + npm itself, then installs dependencies, builds, starts the
server, and copies the loader one-liner to the clipboard. (Tell me if a
UAC/admin dialog needs my click.) Verify `dist\server.js` exists. Do not
re-install Node/deps manually unless START.bat failed — say so plainly
if it did.

2) CONNECT MY AI CLIENT — Work out which MCP client I use (Claude Desktop/
Code, Cursor, VS Code…). Find its MCP config, back it up (timestamped copy
next to it), and merge ONLY this entry (keep my other servers; use the real
absolute path from step 1):
{
  "mcpServers": {
    "roblox": {
      "command": "node",
      "args": ["<ROBLOX-MCP FOLDER>\\dist\\server.js"],
      "env": { "ROBLOX_MCP_PORT": "8787" }
    }
  }
}
Some clients use an `mcp` key instead of `mcpServers` — same fields.

3) RESTART MY CLIENT SO MCP LOADS — MCP servers only start when the client
app launches. Tell me to fully CLOSE and RE-OPEN my AI client app now
(and reopen this chat if needed), then wait for me to confirm I'm back.
If it supports reloading MCP servers/sessions without a restart, use that
instead. After restart, check that the `roblox` tools (e.g.
`executor_status`) are available. If they're missing, re-check the config
path and JSON validity, then have me restart the client once more.

4) LOAD THE LOADER IN-GAME — Tell me to join a game, open my executor, and
paste (Ctrl+V — START.bat already put the one-liner on the clipboard) then
Execute it, once per game session. Pasting the whole file from
http://127.0.0.1:8787/loader.lua works too. Wait until I confirm I
executed it.

5) VERIFY IT'S LIVE — In order: call `executor_status` (a client must be
connected), then `executor_capabilities` (a present/missing scan matrix),
then optionally `executor_selftest`. If anything fails, fix it using the
troubleshooting table in `docs/TUTORIAL.md` inside the Roblox-MCP folder
(usual culprits: wrong config path, client not restarted, loader not
pasted/executed, executor without request/http_request/syn.request, port
mismatch between server and loader).

6) FINISH — Once the scan succeeds, tell me plainly: "✅ Roblox-MCP is live
and ready to use." Then summarize where you installed it, which client you
connected, and what my executor can do (decompile? remotes? screenshots?)
from the scan — and give me 3 example prompts to try. Remind me: paste the
loader once per game session, and if I ever change the MCP config I must
close/re-open the client app for it to take effect. Don't run destructive
in-game actions without asking me first.
```

</details>

Prefer hands-on? Unzip the release zip, run `START.bat` — on a clean
Windows machine it installs Node LTS + npm, installs dependencies, builds,
starts the server, and puts the loader one-liner on your clipboard — then
the [beginner Tutorial](docs/TUTORIAL.md) walks the client wiring manually
in about ten minutes.

## Why this exists

Every executor exposes a different API surface — `decompile` here, only `getscriptbytecode`
there, `request` under `syn.request` somewhere else. Tools built on assumptions fire guessed
calls into your client and fail confusingly, or worse, silently do the wrong thing.

Roblox-MCP flips it: the loader **scans the real environment** (121-API `typeof` matrix) and
reports what exists. The server caches that report, dynamically lists only the tools your
executor can actually run, and blocks the rest with a structured explanation naming the missing
API. If it wasn't in the scan, it isn't called — **no fake screenshots, no invented remotes,
no fabricated source**.

## What you can do

- **Copy the whole game into Studio (optional).** Not needed to build or run cheats -
  `saveinstance_export` is there when you want the place offline: it writes a binary, Studio-openable
  `.rbxl` with a built-in serializer - no network fetch at export time - including scripts,
  with decode-verified bytecode embedded where decompile fails. Measured live: 100% of 153,622 instances,
  99.91% bytecode recovery on decompile failures. See
  [Optional: copy the whole game](#optional-copy-the-whole-game).
  > *"Export this place, open it in Studio, and extract the `.luac` sidecars for the scripts
  > that wouldn't decompile."*
- **Understand an unknown game in one call.** `game_dump` / `game_brief` bundle live info,
  class histogram, services, and remotes into a single orientation report — gaps come back as
  honest caveats, never invented data.
  > *"Use the dump-game prompt and tell me what this game is, how its remotes are organized,
  > and what looks dead."*
- **Decompile and search every script in the game.** Harvest every script into a searchable
  corpus, then substring / semantic (TF-IDF) / bytecode-constant search across all of it, with
  reference-graph and call-graph queries on top.
  > *"Harvest this place, then find every script that references `PurchaseItem` and who calls it."*
- **Learn remotes instead of guessing arguments.** Shadow-spy traffic hook-free, learn
  per-remote argument schemas with confidence levels, generate ready-to-paste call templates,
  and fire with before/after verification and causal correlation.
  > *"Watch `RemoteEvent` traffic for a minute, learn the schema, then show me templates."*
- **Iterate on cheats with an undo button.** `executor_execute` statically flags destructive
  patterns before dispatch, can snapshot before/after (`diff`), and `rollback` reverts added
  instances and changed properties — even if the execution errored halfway.
  > *"Run this, show me the diff, and roll it back if the change count looks wrong."*
- **Automate like a player.** Executor input, host window focus/screenshots/video, world-to-screen
  projection, bookmarks, teleports, and UI text — gated on what your executor actually supports.
- **Keep knowledge between sessions.** Per-place profiles with version history and diffs,
  dead-remote detection, coverage audits, and notes persist under `.roblox-mcp/` — watchers
  restore stopped, so nothing runs unattended behind your back.

## Optional: copy the whole game

Copying the place into Studio is a feature, not a requirement — everything above works
against the live client without exporting anything. When you do want an offline copy,
our built-in saveinstance engine is the most complete one we have measured.

**Measured live on Blade Ball (place `16281300371`, v1.0.2):**

| Metric | Result |
| --- | --- |
| Full map / instance fidelity | **100% — 153,622 / 153,622 instances** and **315 / 315 classes** in a 144 MB binary `.rbxl`; 3,668 property chunks; exact chunk walk to EOF |
| Script bytecode recovery | **99.91% — 1,136 / 1,137 decompile-failure placeholders** carry decode-verified bytecode readings; only 1 plain placeholder (**0.0021%** of 46,429 script sources scanned); 0 corrupt, 0 unsupported versions, 0 path mismatches |
| Content & attributes | 43,203 Content references and 18,457 non-empty AttributesSerialize blobs (1.35 MB) round-trip into Studio |
| Local-only export | **100% local** — pure-Luau binary serializer built into the loader; no network fetch at export time, no remote decompiler egress |
| Transfer size | **84% smaller** — opt-in LZ4 retrieval measured **59 MB → 9.5 MB** (6.2x) |

Every export reports its own counters, so the numbers above are reproducible, not promises.
`saveinstance_export` writes a Studio-openable `.rbxl` (binary default, XML available) with
scripts included: decompiled where your executor can decompile, and where it can't, the
export embeds a **decode-verified bytecode reading** instead of an empty placeholder.
`saveinstance_bytecode_extract` pulls those readings back out as `.luac` sidecar files for
offline disassembly. Retrieval to the host is LZ4-compressed via `saveinstance_retrieve`.

| Export path | Format | Code at export time | When decompile fails | Offline? |
| --- | --- | --- | --- | --- |
| XML savers (USSI lineage) | Text XML | Runtime-downloaded code | Text-only; scripts sent to a remote decompiler | No — downloads code and egresses scripts |
| Executor-native `saveinstance` | Binary | Serializer fetched from the network at call time | Depends on the executor | No — a failed fetch fails the export |
| **Roblox-MCP built-in** | **Binary `.rbxl`** | **Built into the loader; no fetch, no remote decompiler** | **Decode-verified bytecode embedded (99.91% of failures, measured); `.luac` sidecars via `saveinstance_bytecode_extract`** | **Yes** |

## How it compares

| | Raw executor scripting | Generic "execute Lua" MCP | **Roblox-MCP** |
| --- | --- | --- | --- |
| Knows what your executor supports | You memorize it | Assumes | **Runtime scan + capability gates** |
| Copy the game to Studio | XML savers / network-fetched serializers | — | **Built-in binary serializer, bytecode-backed scripts, offline** |
| Game/script/remote intelligence | Manual `print` fishing | Blind execution | **140 exploration, corpus, graph & learning tools** |
| Safe experimentation | None | None | **Preflight scan, snapshots, diff, rollback, undo** |
| Honest failures | Silent nils | Timeouts | **Structured errors naming the missing API** |
| Works with your AI client | No | Minimal | **Full MCP: tools + resources + prompts** |

## How it works

```
MCP client (Claude / Cursor / …)
        │  stdio (JSON-RPC, MCP)
        ▼
src/server.ts ── McpServer (140 tools · 7 resources · 3 prompts)
        │
        ▼  in-process
Bridge (src/bridge.ts) ── HTTP on 127.0.0.1:$ROBLOX_MCP_PORT (default 8787)
        │  GET /poll · POST /result · POST|GET /capabilities · GET /loader.lua · GET /health
        ▼
roblox/loader.lua ── pasted into your executor; scans, long-polls, runs jobs, posts results
        ▼
Roblox client (inside the executor's Luau environment)
```

The MCP server and bridge are one process; starting your client starts both. The loader only
ever talks to loopback. The wire protocol is **v14**, versioned on both sides (bridge and
loader bump together; a mismatch warns instead of failing hard). Version announcements ride
the loader/server headers and the `START.bat` release banner: a newer release is announced
once, silently when offline or already current.

## Quickstart

All you need: Windows, an MCP client, and a Roblox executor exposing an HTTP function
from Luau (`request` / `http_request` / `syn.request`). Node is handled for you.

1. **Unzip and run `START.bat`** — download the newest release zip, unzip it whole to a
   clear folder, and run `START.bat`. On a clean Windows machine it installs Node LTS +
   npm, installs dependencies, builds, and starts the server — then copies the loader
   one-liner to your clipboard and shows a banner if a newer release is out. (Cloning the
   repo instead? Same thing: run `START.bat`, or `npm install && npm run build` yourself —
   Node 20+ required, 22 LTS recommended.)
2. **Connect your client** — copy [`mcp.example.json`](mcp.example.json), fix the path to
   this folder's `dist/server.js`, restart the client.
3. **Load the loader** — join a game, open your executor, press Ctrl+V (START.bat already
   put the one-liner on the clipboard) and Execute:
   `loadstring(game:HttpGet("https://raw.githubusercontent.com/Code-Leafy/Roblox-MCP/main/roblox/bootstrapper.lua"))()`
   (It pulls the real loader from your local bridge at `http://127.0.0.1:8787/loader.lua`,
   token + port already substituted; opening that URL and pasting the whole file works too.)
   Once per game session either way; re-pasting takes over cleanly.
4. **Scan first, always** — `executor_status` → `executor_capabilities` → (optional)
   `executor_selftest`. Gated tools stay blocked until the scan lands — by design.

Step-by-step with token setup and troubleshooting: **[User Guide](docs/GUIDE.md)**.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `ROBLOX_MCP_PORT` | `8787` | Loopback bridge port (`127.0.0.1` only). The loader's `BRIDGE_URL` must match. |
| `ROBLOX_MCP_TOKEN` | *(unset)* | Optional shared secret — set it (and the same token in the loader) so only you can post jobs. See [SECURITY.md](SECURITY.md). |
| `ROBLOX_MCP_DEBUG` | *(unset)* | `1` enables bridge poll/job lifecycle logs on stderr. |
| `ROBLOX_MCP_DYNAMIC_TOOLS` | *(on)* | `0` lists every registered tool regardless of scan/probes (escape hatch). |

## Honest limits

A connected client only holds what the server **replicated to it** — so does Roblox-MCP.
Server-only scripts, other players' `PlayerGui`, private asset bytes, and expanded
terrain/union blobs aren't in the client to copy, decompile, or export. When a tool can't
see something, it says so instead of inventing it.

## Security, plainly

The bridge binds to `127.0.0.1` only — never the network. But it is a **local code-execution
service by design**: without a token, any local process can execute Luau in your connected
client. Set `ROBLOX_MCP_TOKEN` on shared machines, run only trusted executors/loaders, and
stop the server when you're done. Full threat model: [`SECURITY.md`](SECURITY.md).

## Resources & prompts

Beyond the 140 tools, Roblox-MCP registers **7 resources** (`roblox://place/{placeId}`,
`roblox://remotes/{placeId}`, `roblox://scripts/{placeId}`, `roblox://library/{name}`,
`roblox://clients`, `roblox://tools`, `roblox://cookbook`) and **3 guided prompts**
(`analyze-game`, `dump-game`, `cookbook`) that walk your AI through the right tool
sequence instead of improvising.

## All 140 tools

140 registered: 77 listed by default, 63 gated until your executor's runtime scan proves
the API they need. Gated tools block with the missing API named — they never fire a
guessed call.

### Core & execution

Start here: scan your executor, execute code safely, and see what is connected.

| Tool | What it does |
| --- | --- |
| `executor_capabilities` | Dispatch a scan job to the Roblox loader, cache the CapabilityReport, and return the present/missing matrix. |
| `executor_execute` | Execute Lua code in the connected Roblox client via the loader. |
| `executor_compile` | Compile-check Luau code in the connected client via the loader compile job (loadstring-gated soft verdict {compiled, error?}); never runs… |
| `executor_status` | Bridge/client status and cached capability summary. |
| `executor_selftest` | Run the capability probe suite against the target client (default: authoritative/selected client) and re-apply probe-driven tool enablement. |
| `executor_tools_status` | Dynamic tool enablement status: per-tool enabled state + reasons, connected clients, latest probe summary per client, and whether dynamic… |
| `tool_search` | Meta-search every registered tool by name/description keywords; returns matches with current enabled state and requirement kind (helps… |
| `client_select` | Pin the sticky default Roblox client for calls that omit `client` (bridge selectClient); pass client:null to clear. |
| `client_alias` | Set (or clear with alias:null) a human alias for a connected Roblox client session (bridge setClientAlias; in-memory only, freed when the… |
| `bridge_attach` | Report bridge health/attachment: {attached, attachment, clients}. |
| `wait_for_client` | Wait for a connected (optionally selected) Roblox client session. |

### Game exploration

Map the DataModel: services, classes, instances, and one-call game reports.

| Tool | What it does |
| --- | --- |
| `instance_tree` | Get a bounded instance tree from the game (root path, depth/child caps). |
| `instance_search` | Search instances by name/class/path in the game. |
| `instance_properties` | Read properties of one instance (path, or name/className first match) via the loader. |
| `instance_find` | Find instances by className (IsA hierarchy), namePattern substring, tag, attribute, or propertyEquals via the loader; paged with… |
| `class_histogram` | Count instances by class (and top-level service/child) from the loader in one bounded pass; counts only. |
| `services_inventory` | Probe known services with FindService only (optional explicit services list) from the loader; client-side presence only. |
| `game_explorer_report` | Server-side explorer completeness report reconciling a class histogram, an instance tree, and optional per-path property results. |
| `game_tree_render` | Fetch an instance_tree job from the client and render it server-side as budgeted text/markdown (renderTree). |
| `game_info` | Read-only game/player/camera summary from the loader (no capability gate). |
| `game_brief` | Orientation brief for a place (server-side): buildBrief over the stored GameProfile (counts + history trend), capability coverage summary,… |
| `game_dump` | Composite game dump bundle: live client parts via loader jobs (game_info, class_histogram, services_inventory, remote_list) plus… |

### Scripts, decompilation & analysis

List, decompile, beautify, outline, and search every script in the game.

| Tool | What it does |
| --- | --- |
| `script_list` | List scripts in the game. Result value is the (possibly limit-truncated) array; totalCount/truncated mirror the loader totals. Filters… |
| `script_search` | Search scripts by query/name (script NAMES/paths only; for source content use scripts_search_corpus). |
| `script_decompile` | Decompile a script (requires decompile/getscriptbytecode in scan). |
| `script_beautify` | Decompile a script (decompile/getscriptbytecode gate, a la script_decompile) and beautify the source server-side (StyLua when available,… |
| `script_outline` | Outline a script as JSON (top-level items, functions, exports, requires, services, remote calls, signals, rename heuristics). |
| `script_analyze` | Analyze Luau source server-side (strings, urls, remote names, numbers, requires). |
| `script_grep` | Search live script BYTECODE constants for a query (getscriptbytecode gate; decompile not required). |
| `api_lookup` | Server-side lookup over the curated Roblox API catalog (no client job). |
| `bytecode_constants` | Fetch a script's bytecode from the client (script_bytecode job, requires getscriptbytecode) and parse it server-side; returns string/number… |
| `bytecode_disasm` | Fetch a script's bytecode from the client (script_bytecode job, requires getscriptbytecode) and disassemble it server-side with the pure-TS… |
| `script_provenance` | Best-effort script provenance (loader script_provenance job; gated on getcallingscript/getscriptfromthread): calling script and… |
| `scripts_harvest` | Bulk-harvest scripts from the client through existing bridge jobs only (script_list / script_decompile / script_bytecode; no host eval):… |
| `scripts_search_corpus` | Search harvested script sources stored in the server-side ScriptCorpus (.roblox-mcp/corpus VFS; filled by scripts_harvest). |
| `reference_graph` | Build a reference graph over harvested corpus script sources (remote call sites + require edges, optionally joined with learned remote… |
| `script_library_save` | Save (create/overwrite) a Lua script in the host script library (.roblox-mcp/library). |
| `script_library_list` | List host script-library entries (metadata only, no source). |
| `script_library_run` | Run a saved library script on one client (client arg) or broadcast to every connected client (broadcast:true or client:"*"). |

### Remotes, network & traffic

Spy on, learn, and fire RemoteEvents/RemoteFunctions — with verified results.

| Tool | What it does |
| --- | --- |
| `remote_list` | List RemoteEvents/UnreliableRemoteEvents/RemoteFunctions present in the game. |
| `remote_inventory` | Fetch remote_list from the client (RemoteEvent/UnreliableRemoteEvent/RemoteFunction) and build + render a grouped remote inventory… |
| `remote_spy_start` | Start the hook-based remote spy (requires hookmetamethod/hookfunction in scan). |
| `remote_spy_stop` | Stop remote-spy recording. Reports active:false while keeping hooked/mode/filter/methods and a note that installed pass-through hooks… |
| `remote_spy_poll` | Hook-free remote-spy fallback: sample instance-tree signatures over a bounded window (windowMs clamp 0..30000, intervalMs clamp 25..5000,… |
| `remote_events` | Read buffered remote-spy events from the client. |
| `remote_fire` | Fire a RemoteEvent (FireServer) or invoke a RemoteFunction (InvokeServer, invoke:true) in the client via the loader remote_fire job. |
| `remote_template` | Server-side remote-call templates built from recent RemoteShadowStore traffic (no client needed): groups the last 500 stored shadow events… |
| `remote_schema` | Learn per-remote argument schemas from the server-side RemoteShadowStore (RemoteSchemaLearner): per-remote type distribution per argument… |
| `remote_shadow_start` | Start hook-free remote shadow taps on the client (loader shadow_start job: additive OnClientEvent connections on… |
| `remote_shadow_stop` | Stop hook-free remote shadow taps on the client (loader shadow_stop job: disconnects shadow connections; buffered events are retained for a… |
| `remote_shadow_events` | Drain buffered shadow events from the client (loader shadow_events job), record each into the server-side RemoteShadowStore under the… |
| `remote_shadow_query` | Query the server-side RemoteShadowStore only (no client needed): filter stored shadow events by remotePath / className / clientKey /… |
| `network_list` | List Network-module remote endpoints via the loader's distinct network_list handler (MB-39; NOT a duplicate of remote_list): items carry… |
| `network_fire` | Fire/call a network remote by path, remotePath or name (aliases canonicalized into payload.path). |
| `dead_remotes` | Server-side dead-remote finder for a place: profile-inventoried remotes (GameProfileStore inventories) that no harvested corpus script… |
| `flow_recorder` | Record a remote-call flow in the client via loader flow_start/flow_events/flow_stop jobs (ungated like status_pill; flow_start soft-fails… |
| `remote_watch` | Thin alias over the persistent WatcherEngine using type remote_activity: action start\|events\|stop\|list. |

### Mutation, snapshots, watchers & jobs

Change the game safely (undo/rollback), diff snapshots, watch state, run background jobs.

| Tool | What it does |
| --- | --- |
| `instance_set_properties` | Set properties on one instance via the loader (instance_set_properties job; per-key results). |
| `instance_create` | Create an instance of className under parentPath via the loader (instance_create job; optional name/properties, parented last). |
| `instance_destroy` | Destroy one instance by path via the loader (instance_destroy job; refuses the DataModel root). |
| `instance_undo` | Undo the newest recorded instance mutation for the effective/explicit client (UndoLedger.undoLast) by executing its inverse through the… |
| `snapshot_take` | Take a snapshot (instance_tree) and cache it server-side by id for snapshot_diff. |
| `snapshot_diff` | Diff two cached snapshots with a generic JSON diff. |
| `wait_for` | Ask the loader to wait until a condition holds, up to timeoutMs (loader long-polls until satisfied or throws a timeout error). |
| `watch_start` | Start a persistent server-side watcher (WatcherEngine) that polls a loader job on an interval: property_change (path+property), predicate… |
| `watch_stop` | Stop a watcher by id (clears its poll interval; in-flight poll discarded). |
| `watch_events` | Drain retained events for a watcher (oldest-first; sinceId exclusive, limit caps). |
| `watch_list` | List all watchers (running and stopped) with type/status/event count/lastPollAt/lastError from the WatcherEngine. |
| `job_start` | Start an async bridge job without awaiting it (JobRegistry over submitJob): kind must be a known loader HANDLERS kind (see LOADER_JOB_KINDS… |
| `job_status` | Poll an async job started by job_start: returns the registry record (status running\|done\|failed\|cancelled\|scheduled, result/error when… |
| `job_cancel` | Abandon an async job by registry id: marks the record cancelled and ignores its late settlement; the underlying bridge promise is NOT… |
| `job_poll` | Poll an async job (alias of job_status with the friendlier id/jobId + wait naming). |

### Client control & input

Console, teleports, bookmarks, UI text, screenshots, and executor input.

| Tool | What it does |
| --- | --- |
| `screenshot` | Capture a screenshot, executor-first with host fallback: if the capability scan shows a real capture API… |
| `click` | Click at screen coordinates (requires VirtualInputManager/keypress/mouse* in scan). |
| `key_press` | Press a key (requires VirtualInputManager/keypress in scan). |
| `type_text` | Type text (requires VirtualInputManager/keypress in scan). |
| `console_read` | Read client console logs buffered by the loader. |
| `console_clear` | Clear client console buffer in the loader. |
| `teleport_to_place` | Teleport the local player to a place via the loader (scan required, like other loader jobs). |
| `server_hop` | Teleport to a specific server instance (placeId + jobId) via the loader. |
| `bookmark` | Save/list/goto/delete named CFrame bookmarks in the client via loader bookmark_save/list/goto/delete jobs (ungated like status_pill; pure… |
| `status_pill` | Show or hide the loader status pill ("RobloxMCPStatus" ScreenGui in LocalPlayer.PlayerGui; loader status_pill job, pure Luau). |
| `ui_text` | Collect visible UI text from the client via the loader ui_text job (ungated like status_pill; pure Luau GuiObject text scan). |
| `world_to_screen` | Project a world position [x,y,z] to screen pixels server-side (pure projection from a serialized CFrame camera:… |

### Executor internals (advanced)

GC, registry, upvalues, connections, Drawing, WebSockets, actors, and more — all capability-gated.

| Tool | What it does |
| --- | --- |
| `drawing_create` | Create a live Drawing object in the client (loader drawing_create job; gated on Drawing.new). |
| `drawing_update` | Update props of a live Drawing object by id (loader drawing_update job; gated on Drawing.new). |
| `drawing_remove` | Destroy/remove a live Drawing object by id (loader drawing_remove job; gated on Drawing.new). |
| `drawing_list` | List live Drawing objects tracked by the loader (loader drawing_list job; gated on Drawing.new). |
| `ws_connect` | Open an executor WebSocket from the client (loader ws_connect job; gated on WebSocket.connect/WebSocket.new). |
| `ws_send` | Send text on an open executor WebSocket by id (loader ws_send job). |
| `ws_poll` | Drain buffered incoming messages from an executor WebSocket by id (loader ws_poll job; capped buffer). |
| `ws_close` | Close an executor WebSocket by id (loader ws_close job; optional numeric code/reason). |
| `getconnections` | List connections of a signal without firing them (loader getconnections job; gated on getconnections). |
| `connections_of` | List connections on a signal/path or remote via getconnections (gate). |
| `search_gc` | Scan the client GC via getgc (loader search_gc/gc_scan job; gated on getgc/filtergc): type histogram + capped serialized sample. |
| `heap_strings` | Harvest strings from the client GC via getgc(true) (loader heap_strings job; gated on getgc): deduplicated printable strings >=4 chars,… |
| `registry_find` | Scan the client Lua registry (getreg/debug.getregistry; loader registry_find job, gated on getreg) for tables containing ALL of `keys` —… |
| `registry_table` | Inspect the Luau registry via a safe server-side handle (getreg gate). |
| `upvalues` | Read a function's upvalues via getupvalues/debug.getupvalues (gate). |
| `saveinstance_export` | Export the DataModel (or a subtree) to a Studio-openable `.rbxl` via the loader's built-in pure-Luau binary serializer — no network fetch at export time, scripts included with decode-verified bytecode where decompile fails (binary default, XML available; an executor-native saveinstance is only a fallback when the built-in is unavailable). |
| `saveinstance_retrieve` | Retrieve a saveinstance export from disk, LZ4-compressed over the bridge (measured 59 MB → 9.5 MB). |
| `saveinstance_bytecode_extract` | Extract decode-verified bytecode readings from a saveinstance export as `.luac` sidecar files (host-side; works offline from the stored export). |
| `telemetry` | Sample client telemetry (loader telemetry job): fps, pingMs, memoryKb with per-field sources; unavailable fields are honest nulls. |
| `fpscap_get` | Read the executor FPS cap via getfpscap (loader fpscap_get job; gated on getfpscap). |
| `fpscap_set` | Set the executor FPS cap via setfpscap (loader fpscap_set job; gated on setfpscap). |
| `thread_identity_get` | Read the calling thread identity via getthreadidentity (loader thread_identity_get job; gated on getthreadidentity). |
| `thread_identity_set` | Set the calling thread identity via setthreadidentity (loader thread_identity_set job; gated on setthreadidentity). |
| `actors_list` | List parallel Luau actors via getactors (loader actors_list job; gated on getactors; checkparallel presence reported when available). |
| `metatable_inspect` | READ-ONLY raw-metatable inspection via getrawmetatable/isreadonly (loader metatable_inspect job; gated on getrawmetatable): hasMetatable,… |
| `hidden_props` | Read hidden properties via gethiddenproperty (loader hidden_props job; gated on gethiddenproperty) with isscriptable flags when available. |
| `signal_extras` | Inspect a signal on an instance (loader signal_extras job): resolved signal type plus OPTIONAL executor extras — getsignalarguments… |
| `teleport_queue_read` | Read the executor teleport queue via getteleportqueue (loader teleport_queue_read job; gated on getteleportqueue). |
| `teleport_queue_clear` | Clear the executor teleport queue (loader teleport_queue_clear job; gated on clearteleportqueue/clear_teleport_queue, whichever spelling… |

### Windows host

Real OS-level control: windows, screenshots/video, clicks, close, autoexec install.

| Tool | What it does |
| --- | --- |
| `host_list_roblox` | List running RobloxPlayerBeta processes and their game windows (Windows only). |
| `host_focus_roblox` | Bring a Roblox window to the foreground by pid or hwnd (Windows only). |
| `host_restart_roblox` | Gracefully restart a Roblox client by pid, relaunching the same exePath (Windows only). |
| `host_launch_uri` | Launch a roblox:// or roblox-player: URI via the shell handler (scheme validated by windows.launchUri; Windows only). |
| `host_screenshot` | Capture a Roblox window as an MCP image (Windows only). |
| `host_video_capture` | Capture a bounded series of PrintWindow PNG frames from a Roblox window (Windows only; duration/fps/maxFrames are clamped by captureVideo). |
| `host_click` | One click at absolute screen coordinates (Windows only). |
| `host_key` | One key tap by name (or vk code) in the focused window (Windows only). |
| `host_type` | Type text into the focused control as one action (Windows only). |
| `host_close_roblox` | Gracefully close a Roblox client by pid (CloseMainWindow + bounded wait; never force-kills). |
| `autoexec_install` | Install roblox/loader.lua into an executor autoexec folder on this win32 host. |
| `screenshot_diff` | Pixel-diff two base64 PNG screenshots server-side (8-bit PNG decode; threshold compares the largest per-channel delta). |

### Roblox web (no client needed)

Public Roblox data and executor compatibility — works with no game running.

| Tool | What it does |
| --- | --- |
| `roblox_place_info` | Place/universe info via the public Roblox web API (no auth, no gate). |
| `roblox_servers` | One page of public servers for a place (rate-limited upstream: 3 req/min, TTL-cached). |
| `roblox_search_games` | Omni-search public games by keyword (no auth, no gate). |
| `roblox_server_pick` | Rank public servers for a place deterministically; returns candidates, best, and reasoning. |
| `roblox_charts` | Explore-sort charts/discovery rows via the public Roblox web API (no auth, no client; sort defaults to top-trending). |
| `asset_info` | Public asset/product info for an assetId (or placeId, same economy endpoint) via the unauthenticated Roblox web API; no client needed. |
| `roblox_join_server` | Join a place/server: build a roblox:// deeplink (or use a caller-supplied uri/shareLink) and launch it on this host. |
| `executor_compat` | Executor compatibility lookup over the local researched dataset (server-side, no client/network): no args returns summary+full list; name… |

### Profiles, notes & coverage

Persistent per-game knowledge: profiles with history/diff, notes, coverage audits.

| Tool | What it does |
| --- | --- |
| `game_notes_save` | Save a note keyed by placeId (server-side, persisted best-effort to ./game-notes.json). |
| `game_notes_get` | Get a saved note by placeId. |
| `game_notes_search` | Search saved notes by text (placeId, gameName, note). |
| `game_profile` | Per-place game profile store actions (server-side, no client): get a stored profile, ingest source/bytecode/discovery inventories, search… |
| `game_profile_report` | Render a stored GameProfile (GameProfileStore) as a markdown report. |
| `profile_prune` | Prune stored game profiles by count and age (GameProfileStore.prune): keep at most maxProfiles (prune default 50) and drop profiles older… |
| `coverage_report` | Coverage audit matrix (services x content types) with effective verdicts for the effective client's latest capability scan (server-side; no… |

## Development

```bash
npm ci
npm run build      # tsc → dist/
npm run typecheck  # tsc --noEmit
npm test           # build + full node:test suite (1,300+ tests, no live Roblox needed)
node scripts/bench-bridge.mjs   # optional bridge throughput bench
```

Contributions welcome — see [`CONTRIBUTING.md`](CONTRIBUTING.md) and [`AGENTS.md`](AGENTS.md)
for the repo rules that keep the suite green (no guessed APIs, protocol versioned on both
sides, every tool registered in `TOOL_REQUIREMENTS`). Releases are cut from `vX.Y.Z` tags —
see [`docs/RELEASE.md`](docs/RELEASE.md) and [`CHANGELOG.md`](CHANGELOG.md).
The loader and server headers announce a newer release, and `START.bat` shows it in its
release banner — once, silently when offline or already current.

Host-side tools require Windows; executor-side tools run anywhere Node + a supporting
executor do.

## Star history

[![Star History Chart](https://api.star-history.com/svg?repos=Code-Leafy/Roblox-MCP&type=Date&theme=dark)](https://star-history.com/#Code-Leafy/Roblox-MCP&Date)

## License

MIT — see [`LICENSE`](LICENSE). Use at your own risk; only run executors you trust.
