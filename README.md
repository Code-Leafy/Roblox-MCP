<p align="center"><img src="assets/readme/top-banner.svg" alt="Roblox-MCP: give your AI hands in a live Roblox game. Claude, Cursor, or VS Code connects to a running Roblox game." width="100%"></p>

<p align="center"><img src="assets/readme/version.svg" alt="release v1.0.4">
<img src="assets/readme/tools.svg" alt="177 tools">
<img src="assets/readme/resources.svg" alt="7 resources + 3 prompts">
<img src="assets/readme/tests.svg" alt="tests 1468 passing"></p>

<p align="center"><a href="#example">Example</a> · <a href="#quick-start">Quick start</a> · <a href="#what-it-does">What it does</a> · <a href="#works-with-any-executor">Any executor</a> · <a href="#export-to-studio">Export to Studio</a> · <a href="#tools-and-resources">Tools</a> · <a href="docs/TUTORIAL.md">Tutorial</a> · <a href="docs/reference.md">Reference</a></p>

Roblox-MCP is a local MCP server for Roblox executors. It connects Claude, Cursor, or VS Code to the game you are playing, so your AI can inspect the place, decompile and search its scripts, learn and fire remotes, edit with undo, and export the whole map to Roblox Studio.

## Example

Ask for something real. The AI maps the place, harvests the scripts, reads the code, and writes the loop.

<img src="assets/readme/shot-chat.svg" alt="Example Claude session: a prompt asks for aimbot cheats for Rivals that find player hitboxes and make every shot lock on. The client searches the script corpus for Head, finds the head lookup in RivalsClient, and projects the head position to a screen point in a short Luau snippet." width="100%">

## Quick start

**You need:** Windows, an MCP client (Claude Desktop, Claude Code, Cursor, or VS Code), and an executor with an HTTP function (`request`, `http_request`, or `syn.request`).

1. **Run `START.bat`.** Download `roblox-mcp-v1.0.4.zip` from [Releases](https://github.com/Code-Leafy/Roblox-MCP/releases), unzip the folder, and run `START.bat`. It installs Node if missing, builds, starts the server, and copies the loader line. Wait for `SERVER RUNNING`.
2. **Connect your MCP client.** Copy `mcp.example.json` into your client's config, keep your other servers, and point `args` at `dist\server.js` inside the unzipped folder. Restart the client.
3. **Paste the loader in-game.** Open your executor, paste the loader line, and run it once per game session. It only talks to `127.0.0.1:8787`.

**Loader line**

<pre><code><span class="tok-f">loadstring</span>(game:<span class="tok-f">HttpGet</span>(<span class="tok-s">"https://raw.githubusercontent.com/Code-Leafy/Roblox-MCP/main/roblox/bootstrapper.lua"</span>))()</code></pre>

**Client config** (`mcp.example.json`)

<pre><code>{
  <span class="tok-t">"mcpServers"</span>: {
    <span class="tok-t">"roblox"</span>: {
      <span class="tok-t">"command"</span>: <span class="tok-s">"node"</span>,
      <span class="tok-t">"args"</span>: [<span class="tok-s">"&lt;ROBLOX-MCP FOLDER&gt;\dist\server.js"</span>],
      <span class="tok-t">"env"</span>: { <span class="tok-t">"ROBLOX_MCP_PORT"</span>: <span class="tok-s">"8787"</span> }
    }
  }
}</code></pre>

**Check the connection.** Ask your client to call `executor_status`, then `executor_capabilities`. The first says whether a client is connected; the second returns what your executor can actually do.

## What it does

- **Map the game.** `game_brief` and `game_dump` return services, classes, players, remotes, and UI in one call. Anything the client cannot see comes back as a caveat instead of a guess. `instance_tree`, `instance_search`, and `instance_properties` drill into any instance, and `players_snapshot` and `workspace_raycast` answer player and raycast questions in one call.
- **Read every script.** `scripts_harvest` decompiles the scripts into a local corpus. Search it by substring, TF-IDF similarity (`mode: "semantic"`), or bytecode constants. `reference_graph` shows who references a name or calls a function; `script_grep`, `script_outline`, and `bytecode_disasm` cover the rest.
- **Learn remotes instead of guessing arguments.** `remote_shadow_start` taps RemoteEvent and RemoteFunction traffic without hooks. `remote_schema` learns argument types from what it sees, `remote_template` prints a ready-to-run call, and `remote_fire` can snapshot before and after to confirm what changed. `dead_remotes` lists remotes that nothing references.
- **Inspect live functions.** `function_info`, `function_constants`, and `function_protos` read a closure's debug info, constants, and child closures without calling it — handles minted by `connections_of`, `search_gc`, and `upvalues` feed straight in, and `script_decompile` can decompile by closure handle. `genv_get`/`genv_set` read and seed your own `getgenv` keys, `hook_inventory` reports the hooks MCP owns, and `script_session_start`/`stop`/`list` run long-lived chunks you stop cooperatively.
- **Edit with undo.** `instance_set_properties`, `instance_create`, and `instance_destroy` record before-values, and `instance_undo` puts them back. `executor_execute` checks code for destructive patterns before running it, and can snapshot, diff, and roll back. With `rollback: true` it reverts added instances and changed properties even if the code errors halfway.
- **Cover the executor's API surface.** `http_request`, server-side `file_read`/`file_write`/`file_list`, the fire family (`firesignal`, `fireclickdetector`, `fireproximityprompt`, `firetouchinterest`) and `replicatesignal`, `teleport_queue_write`, clipboard read/write, `crypt_op`, `getinstances`/`getloadedmodules`/`getrunnablescripts`, `compareinstances`, and `identifyexecutor` — each gated on the scan naming its API. The deep liveness probes behind `executor_selftest{deep:true}` only report; a failed one never disables a tool by itself.
- **Drive the screen and the Windows host.** `screenshot`, `click`, `key_press`, `type_text`, `mouse_move`, `mouse_button`, `ui_text`, and console tools work where the executor allows them. On Windows, host tools list, focus, restart, or launch Roblox and capture window screenshots or video.
- **More in the box.** Drawing API, WebSockets, `getconnections`, `search_gc`, heap strings, telemetry, per-place profiles, game notes, and `roblox_*` web lookups. A fetch-once instance-tree cache, truncated `tool_search` results, and bounded `executor_execute` strings keep big places cheap.

## Works with any executor

Executors do not expose the same functions. One has `decompile` and another only `getscriptbytecode`. One has `request` and another `syn.request`. At connect time the loader checks which functions exist using `typeof` only, with no hooks, test calls, or input. It sends the 121-API matrix to the server, which lists the tools that can run and keeps the rest gated with the missing API named. Of the 177 tools, 89 are listed by default and 88 wait for the scan.

<img src="assets/readme/shot-scan.svg" alt="Example Claude session: a prompt asks what the executor can actually do. The client calls executor_capabilities, shows the JSON result with presentCount 84 and missing APIs including request, WebSocket.connect, and hookfunction, and notes that missing ones stay gated." width="100%">

## Export to Studio

`saveinstance_export` walks the live client and writes a binary `.rbxl` that opens in Roblox Studio. Scripts stay in the file: decompiled source when the executor can decompile them, or bytecode recovered from the client when decompilation fails, so the script still holds data instead of an empty placeholder. The serializer is built into the loader and written in Luau. It fetches nothing at export time and never sends scripts to a remote decompiler.

<img src="assets/readme/shot-export.svg" alt="Example saveinstance_export result: place.rbxl at 144 MB, 153,622 of 153,622 instances, 315 of 315 classes, 99.91% bytecode recovered, and LZ4 transfer from 59 MB to 9.5 MB, 84% smaller." width="100%">

Measured on a 153,622-instance place:

- **153,622 / 153,622 instances** across **315 / 315 classes**, written to a 144 MB binary `.rbxl`
- **1,136 / 1,137 decompile-failure scripts (99.91%)** still carry decode-verified bytecode
- **3,668 property chunks**, 43,203 Content references, 18,457 AttributeSerialize blobs (1.35 MB)
- **LZ4 retrieval:** 59 MB to 9.5 MB over the bridge (84% smaller, 6.2×)
- **Integrity:** 0 corrupt chunks, 0 unsupported types, 0 path mismatches

Every export prints its own counters, so you can check these numbers on your own place. `saveinstance_retrieve` moves the file over the bridge with LZ4 compression when enabled, and `saveinstance_bytecode_extract` saves recovered bytecode as `.luac` files for offline disassembly. The comparison below covers XML savers and executor saveinstance.

## Tools and resources

- **177 tools** across 9 groups (full list below).
- **7 resources:** `roblox://place/{placeId}`, `roblox://remotes/{placeId}`, `roblox://scripts/{placeId}`, `roblox://library/{name}`, `roblox://clients`, `roblox://tools`, `roblox://cookbook`.
- **3 guided prompts:** `analyze-game`, `dump-game`, `cookbook`.
- **Local only.** The MCP server and loopback bridge run as one process on `127.0.0.1:8787`, and the loader only needs loopback HTTP. Protocol v14 is checked on both sides, and a mismatch logs a warning instead of failing hard.

<details>
<summary>All 177 tools by group</summary>

<table>
<thead><tr><th>Group</th><th>Count</th><th>Tools</th></tr></thead>
<tbody>
<tr><td><strong>Core &amp; execution</strong></td><td>17</td><td><code>executor_status</code> · <code>executor_capabilities</code> · <code>executor_execute</code> · <code>executor_compile</code> · <code>executor_selftest</code> · <code>executor_tools_status</code> · <code>tool_search</code> · client select/alias · bridge attach · wait_for_client · script sessions (start/stop/list) · <code>file_read</code>/<code>file_write</code>/<code>file_list</code> (server-side)</td></tr>
<tr><td><strong>Game exploration</strong></td><td>17</td><td><code>game_dump</code> · <code>game_brief</code> · <code>game_info</code> · <code>instance_tree</code> · <code>instance_search</code> · <code>instance_properties</code> · <code>instance_find</code> · <code>class_histogram</code> · <code>services_inventory</code> · <code>game_explorer_report</code> · <code>game_tree_render</code> · <code>players_snapshot</code> · <code>workspace_raycast</code> · <code>modules_list</code> · <code>gui_buttons</code> · <code>nil_instances</code> · <code>gethui_tree</code></td></tr>
<tr><td><strong>Scripts &amp; analysis</strong></td><td>17</td><td><code>script_list</code> · <code>script_search</code> · <code>script_decompile</code> · <code>script_beautify</code> · <code>script_outline</code> · <code>script_grep</code> · <code>script_analyze</code> · <code>script_provenance</code> · <code>bytecode_constants</code> · <code>bytecode_disasm</code> · <code>scripts_harvest</code> · <code>scripts_search_corpus</code> · <code>reference_graph</code> · script library save/list/run · <code>module_dump</code></td></tr>
<tr><td><strong>Remotes &amp; traffic</strong></td><td>24</td><td><code>remote_list</code> · <code>remote_inventory</code> · remote spy start/stop/poll + events · shadow taps start/stop/events/query · <code>remote_schema</code> · <code>remote_template</code> · <code>remote_fire</code> · <code>network_list</code> · <code>network_fire</code> · <code>dead_remotes</code> · <code>flow_recorder</code> · <code>remote_watch</code> · fire family (<code>firesignal</code> · <code>fireclickdetector</code> · <code>fireproximityprompt</code> · <code>firetouchinterest</code> · <code>replicatesignal</code>) · <code>teleport_queue_write</code></td></tr>
<tr><td><strong>Mutation &amp; jobs</strong></td><td>15</td><td><code>instance_set_properties</code> / <code>create</code> / <code>destroy</code> / <code>undo</code> · <code>snapshot_take</code> · <code>snapshot_diff</code> · <code>wait_for</code> · watch start/stop/events/list · job start/status/cancel · <code>job_poll</code></td></tr>
<tr><td><strong>Client control</strong></td><td>15</td><td><code>screenshot</code> · <code>click</code> · <code>key_press</code> · <code>type_text</code> · <code>mouse_move</code> · <code>mouse_button</code> · console read/clear · teleports · server hop · bookmarks · <code>status_pill</code> · <code>ui_text</code> · <code>world_to_screen</code> · <code>screen_to_world</code></td></tr>
<tr><td><strong>Executor internals</strong></td><td>44</td><td>Drawing create/update/remove/list · WebSockets connect/send/poll/close · <code>getconnections</code> · <code>connections_of</code> · <code>search_gc</code> · <code>heap_strings</code> · registry find/table · <code>upvalues</code> · <code>function_info</code>/<code>function_constants</code>/<code>function_protos</code> · <code>genv_get</code>/<code>genv_set</code> · <code>hook_inventory</code> · <code>http_request</code> · clipboard read/write · <code>crypt_op</code> · <code>getinstances</code> · <code>getloadedmodules</code> · <code>getrunnablescripts</code> · <code>compareinstances</code> · <code>identifyexecutor</code> · saveinstance export/retrieve/bytecode extract · telemetry · fpscap get/set · thread identity get/set · actors · metatable · hidden props · signal extras · teleport queue read/clear</td></tr>
<tr><td><strong>Windows host</strong></td><td>12</td><td>List/focus/restart/launch/close Roblox · host screenshot &amp; video · host click/key/type · <code>autoexec_install</code> · <code>screenshot_diff</code> (win32 only)</td></tr>
<tr><td><strong>Web · profiles · notes</strong></td><td>16</td><td><code>roblox_place_info</code> · <code>roblox_servers</code> · <code>roblox_search_games</code> · <code>roblox_server_pick</code> · <code>roblox_charts</code> · <code>asset_info</code> · <code>roblox_join_server</code> · <code>executor_compat</code> · <code>api_lookup</code> · game notes save/get/search · <code>game_profile</code> · <code>game_profile_report</code> · <code>profile_prune</code> · <code>coverage_report</code></td></tr>
</tbody></table>

</details>

<details>
<summary>Saveinstance vs the usual savers</summary>

<table>
<thead><tr><th>Method</th><th>Where code comes from</th><th>When decompile fails</th><th>Offline</th></tr></thead>
<tbody>
<tr><td>XML savers (USSI)</td><td>Downloaded at runtime; scripts sent to a remote decompiler</td><td>Text only</td><td>No</td></tr>
<tr><td>Executor saveinstance</td><td>Fetched over the network at call time</td><td>Depends on executor</td><td>No</td></tr>
<tr><td><strong>Roblox-MCP built-in</strong></td><td><strong>Built into the loader</strong></td><td><strong>Bytecode embedded + <code>.luac</code> sidecars</strong></td><td><strong>Yes</strong></td></tr>
</tbody></table>

</details>

<details>
<summary>How it compares</summary>

<table>
<thead><tr><th></th><th>Raw executor scripting</th><th>Generic “execute Lua” MCP</th><th>Roblox-MCP</th></tr></thead>
<tbody>
<tr><td>Knows what your executor supports</td><td>You memorize it</td><td>Assumes</td><td><strong>Runtime scan + capability gates</strong></td></tr>
<tr><td>Copy the game to Studio</td><td>XML savers / network-fetched serializers</td><td>—</td><td><strong>Built-in binary serializer, bytecode-backed, offline</strong></td></tr>
<tr><td>Game / script / remote intelligence</td><td>Manual <code>print</code> fishing</td><td>Blind execution</td><td><strong>177 exploration, corpus, graph &amp; learning tools</strong></td></tr>
<tr><td>Safe experimentation</td><td>None</td><td>None</td><td><strong>Preflight scan, snapshots, diff, rollback, undo</strong></td></tr>
<tr><td>Honest failures</td><td>Silent nils</td><td>Timeouts</td><td><strong>Structured errors naming the missing API</strong></td></tr>
<tr><td>Works with your AI client</td><td>No</td><td>Minimal</td><td><strong>Full MCP: tools + resources + prompts</strong></td></tr>
</tbody></table>

</details>

<details>
<summary>How it works</summary>

<pre><code><span class="tok-f">MCP client</span> (Claude / Cursor / ...)
        │  stdio (JSON-RPC, MCP)
        ▼
<span class="tok-f">src/server.ts</span> ── McpServer (177 tools · 7 resources · 3 prompts)
        │
        ▼  in-process
<span class="tok-f">Bridge (src/bridge.ts)</span> ── HTTP on <span class="tok-s">127.0.0.1:$ROBLOX_MCP_PORT</span> (default 8787)
        │  GET /poll · POST /result · POST|GET /capabilities · GET /loader.lua · GET /health
        ▼
<span class="tok-f">roblox/loader.lua</span> ── pasted into your executor; scans, long-polls, runs jobs, posts results
        ▼
<span class="tok-f">Roblox client</span> (inside the executor's Luau environment)</code></pre>

</details>

<details>
<summary>Configuration</summary>

<table>
<thead><tr><th>Variable</th><th>Default</th><th>Meaning</th></tr></thead>
<tbody>
<tr><td><code>ROBLOX_MCP_PORT</code></td><td><code>8787</code></td><td>Loopback bridge port (<code>127.0.0.1</code> only). The loader's <code>BRIDGE_URL</code> must match.</td></tr>
<tr><td><code>ROBLOX_MCP_TOKEN</code></td><td><em>unset</em></td><td>Optional shared secret — set it (and the same token in the loader) so only you can post jobs. See <code>SECURITY.md</code>.</td></tr>
<tr><td><code>ROBLOX_MCP_DEBUG</code></td><td><em>unset</em></td><td><code>1</code> enables bridge poll/job lifecycle logs on stderr.</td></tr>
<tr><td><code>ROBLOX_MCP_DYNAMIC_TOOLS</code></td><td><em>on</em></td><td><code>0</code> lists every registered tool regardless of scan/probes (escape hatch).</td></tr>
</tbody></table>

</details>

<details>
<summary>Limits and security</summary>

> [!WARNING]
> A connected client only holds what the server **replicated to it**, and so does Roblox-MCP. Server-only scripts, other players' `PlayerGui`, private asset bytes, and expanded terrain or union blobs are not in the client to copy, decompile, or export. When a tool cannot see something, it says so instead of inventing it.

> [!CAUTION]
> The bridge binds to `127.0.0.1` only, never the network. It is still a **local code-execution service by design**: without a token, any local process can execute Luau in your connected client. Set `ROBLOX_MCP_TOKEN` on shared machines, run only trusted executors and loaders, and stop the server when you are done. Full threat model: [SECURITY.md](SECURITY.md).

</details>

<details>
<summary>Development</summary>

<pre><code><span class="tok-c"># install exact deps</span>
npm ci

<span class="tok-c"># compile TypeScript → dist/</span>
npm run build

<span class="tok-c"># type-check only</span>
npm run typecheck

<span class="tok-c"># build + full node:test suite (1,458 passing, no live Roblox needed)</span>
npm test

<span class="tok-c"># optional bridge throughput bench</span>
node scripts/bench-bridge.mjs</code></pre>

Contributions welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md). Releases come from tags; see [docs/RELEASE.md](docs/RELEASE.md) and [CHANGELOG.md](CHANGELOG.md).

</details>

<details>
<summary>AI setup prompt (your AI does the install)</summary>

<p>Copy-paste this prompt to your AI assistant (Claude, Cursor, VS Code — anything that can run commands on your PC). It installs everything, wires your MCP config, walks the loader step, and verifies the connection.</p>
<pre><code>You are setting up Roblox-MCP for me on this Windows PC. Do the work yourself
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
      "args": ["&lt;ROBLOX-MCP FOLDER&gt;\\dist\\server.js"],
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

6) FINISH — Once the scan succeeds, tell me plainly: "Roblox-MCP is live
and ready to use." Then summarize where I installed it, which client you
connected, and what my executor can do (decompile? remotes? screenshots?)
from the scan — and give me 3 example prompts to try. Remind me: paste the
loader once per game session, and if I ever change the MCP config I must
close/re-open the client app for it to take effect. Don't run destructive
in-game actions without asking me first.</code></pre>

</details>

---

<sub>MIT, see <a href="LICENSE">LICENSE</a>. Use at your own risk, and only run executors and loaders you trust.</sub>