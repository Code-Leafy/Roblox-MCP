# Roblox-MCP Guide — what to do, step by step

From a fresh clone to your first successful tool call. Everything runs on
your own machine: the MCP server talks to your AI client, and a small Luau
loader inside your Roblox executor talks to the server over loopback only.

## 1. Prerequisites

- **Node.js 20 or newer** (22 LTS recommended — `.nvmrc` pins it).
- **An MCP client** — Claude Desktop/Code, Cursor, VS Code, or any client
  that supports local stdio MCP servers. Brand new to all of this? Start
  with the [beginner Tutorial](TUTORIAL.md) instead — it assumes nothing.
- **A Roblox executor** that exposes an HTTP function from Luau
  (`request`, `http_request`, or `syn.request`). Without one the loader
  cannot reach the bridge.
- Windows is required only for the host tools (window/screenshot/clipboard
  helpers). Everything executor-side works on any OS.

## 2. Install and build

```bash
git clone https://github.com/Code-Leafy/Roblox-MCP.git
cd Roblox-MCP
npm install
npm run build
npm test        # optional sanity check — no Roblox client needed
```

On Windows you can also double-click `START.bat` (builds, starts the server
hidden, copies the loader one-liner to your clipboard, and prints two
color-coded steps: paste + Execute in your executor, then copy the prompt
block into your AI chat). `STOP.bat` stops it.

## 3. (Recommended) Set a bridge token

The bridge executes arbitrary Luau in your connected client — that is the
point — so on a shared machine, protect it:

1. Pick a token and set it for the server (see step 4:
   `"ROBLOX_MCP_TOKEN": "your-secret"` in the MCP config environment).
2. In `roblox/loader.lua`, set the same value as `BRIDGE_TOKEN`
   (top of file). Every bridge request then requires the
   `x-roblox-mcp-token` header; requests without it get `401`.

Leave both unset only on a single-user machine you fully trust.

## 4. Connect the MCP client

Copy `mcp.example.json` — or merge its `mcpServers` entry into your client
config — and replace the placeholder path with this repo's absolute path:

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

Some clients nest the same fields under an `mcp` key instead of
`mcpServers`; `command` / `args` / `env` are identical either way. Restart
the client so it spawns the server. Starting the server also starts the
bridge on `http://127.0.0.1:8787`.

## 5. Load the loader into your executor

Do this **once per game session**. Fastest: paste this one line into your
executor and Execute —
`loadstring(game:HttpGet("https://raw.githubusercontent.com/Code-Leafy/Roblox-MCP/main/roblox/bootstrapper.lua"))()`
— it pulls the bridge-served loader (port + token substituted) from your PC.
Or manually:

1. Open `http://127.0.0.1:8787/loader.lua` in a browser (or open
   `roblox/loader.lua` in this repo) and copy the whole file.
2. Paste it into your executor and press **Execute**.
3. The loader starts long-polling the bridge. To reload, just paste and run
   the new copy — it takes over from the old instance automatically.
   Never clear the `getgenv` guard keys by hand; that creates zombie
   loaders competing for jobs.

If you changed the port in step 4, update `BRIDGE_URL` at the top of the
loader to match.

## 6. First calls — always scan before gated tools

In your MCP client, call in this order:

1. `executor_status` — is a client connected? (`connected: true`)
2. `executor_capabilities` — runs the runtime scan and caches what your
   executor really exposes. **Gated tools refuse to run before this.**
3. `executor_selftest` — optional behavioral probes; shows what is enabled
   and why (`executor_tools_status` explains any hidden tool).
4. Now use tools: `instance_tree`, `script_search`, `remote_list`,
   `script_decompile`, `executor_execute`, … 177 tools in total (89 listed
   at startup on Windows, 88 gated until the scan); use
   `tool_search` with a keyword to find one without listing them all.

The `analyze-game` prompt is a guided version of this sequence — ask your
client to run the `analyze-game` prompt and it will do steps 1–3 plus a
first harvest for you.

## 7. Daily workflow

- **Per session once:** start the MCP client, paste + execute the loader,
  call `executor_capabilities`.
- **Exploring a game:** `game_explorer_report` or the `dump-game` prompt for
  one-call orientation → `scripts_harvest` → `scripts_search_corpus` →
  `reference_graph` / `dead_remotes` to understand call flow.
- **Watching traffic:** `remote_spy_start` / `remote_events`, or
  `remote_watch` for a standing watcher. Learned argument shapes appear in
  `remote_schema`; reusable calls appear in `remote_template`.
- **Mutating safely:** `executor_execute` flags destructive patterns before
  dispatch (`preflight_block` to hard-refuse). Use `diff: true` to snapshot
  before/after, `rollback: true` to undo an execution, and `instance_undo`
  for property edits.
- **Recovering failed decompiles:** after `saveinstance_export` with
  `scripts.saveBytecodeIfNoDecompile:true`, `saveinstance_bytecode_extract`
  (host-only, no client needed) pulls the embedded bytecode out of the stored
  `.rbxl` and writes verified `.luac` sidecars under `exports/bytecode/`.
- **State survives restarts** under `.roblox-mcp/` (profiles, corpus,
  learned schemas, finished jobs). Watchers restore **stopped** — restart
  them explicitly after a server restart.

### Dev loop for long-lived scripts (sessions)

For code that must keep running in the client across many tool calls —
a watcher, poller, or ticker — use the session runner instead of a
blocking `executor_execute`:

1. `script_session_start{id, code}` spawns the chunk and returns
   `{id, ok}` immediately (it never blocks the job on your loop). The
   loader publishes `getgenv().__ROBLOX_MCP_SESSIONS[id] = {stop=false}`
   first; your chunk polls that session's `stop` flag every iteration
   and exits when it flips.
2. **Stop before re-run.** `script_session_stop{id}` sets the flag
   (cooperative — Luau threads cannot be hard-killed, so the chunk must
   poll). Re-starting the same `id` replaces the running session and
   reports `replaced: true`; check `script_session_list` first so a
   replace is a decision, not an accident. For non-session installs
   (connections, hooks), keep a stop marker in your own `getgenv` key,
   call the previous install's stop first, then publish yours.
3. **Verify without new execute snippets.** Log with `print` and read
   `console_read`; keep counters/config in your own `getgenv` keys and
   read them back with `genv_get` (seed with `genv_set`).
   Loader-internal `__ROBLOX_MCP_*` keys are refused by `genv_get`/`genv_set`
   — use the session tools for session state.
4. Only `script_session_start` is gated on `loadstring` in the scan
   (like `executor_compile`) and refuses before a successful
   `executor_capabilities` scan; `script_session_stop`/`script_session_list`
   need only a scan/client, so stopping always works.

## 8. Stop and update

- Stop: end the MCP session, or `STOP.bat` on Windows. The server flushes
  durability state on shutdown.
- Update: `git pull`, `npm install`, `npm run build`, restart the MCP
  client, then re-paste the loader (one-shot self-update may prompt, but
  re-pasting is always safe). Releases are tagged (`vX.Y.Z`) —
  see [Releases](https://github.com/Code-Leafy/Roblox-MCP/releases); the
  bundled zip contains `dist/`, `roblox/`, and the example config.
  `START.bat` checks the latest GitHub release on each run and prints an
  update banner (silently, if offline); the executor loader likewise
  announces once per session when a newer loader is available — re-pasting
  the bootstrapper one-liner is always safe.

## 9. Troubleshooting

| Symptom | Fix |
| --- | --- |
| “No capability scan cached yet” | Loader not running or not scanned — paste/execute it, then call `executor_capabilities`. |
| Tool hidden or gate-blocked | The scan did not report the required API. Check `executor_tools_status` for the reason; try a different executor/API set. No scan entry = no call, by design. |
| `401` / token mismatch | `ROBLOX_MCP_TOKEN` differs between server and loader (step 3), or set on only one side. Make both agree or unset both. |
| Jobs time out, loader not polling | Executor exposes no HTTP function, or `BRIDGE_URL` port ≠ `ROBLOX_MCP_PORT`. Check `executor_status` / `GET /health`; run the server with `ROBLOX_MCP_DEBUG=1` for poll/job lifecycle logs. |
| Port already in use | Another server instance holds 8787 — that is handled (duplicate spawns exit/shim cleanly). Stop the other instance or change `ROBLOX_MCP_PORT` on both server and loader. |
| Tool list looks stale | Tool listing is capability-aware and updates live. Re-run `executor_capabilities`, or restart the MCP session. `ROBLOX_MCP_DYNAMIC_TOOLS=0` forces the full static list. |
| `unsupported_platform` error | Host tool called off Windows. Host tools are `win32`-only by design. |
| “New loader version available” in the executor | Advisory only — your session keeps working. Re-paste the bootstrapper one-liner (or rerun START.bat to re-copy it), or restart the server if it says the server is the stale side. |
| `UPDATE AVAILABLE` banner from START.bat | A newer release is on GitHub: `git pull`, `npm install`, `npm run build`, re-run START.bat (zip installs: re-download from Releases). The window still started the current version. |
| No version announcement at all | Expected with an older bridge/loader (headers absent) or offline. Version announcements never block the session; check manually in §8. |

Still stuck? Open an issue with your MCP client + OS, Node version, executor
name (from `executor_capabilities`), and the exact error — redacting tokens
and personal paths. See [`SECURITY.md`](../SECURITY.md) for the threat model.
