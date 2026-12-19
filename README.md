<div align="center">

# Roblox-MCP

**Let an AI client inspect, execute, and automate a live Roblox client — safely, with zero guessed calls.**

An [MCP](https://modelcontextprotocol.io) server (139 tools · 7 resources · 3 prompts) with a
loopback-only HTTP bridge and a Luau loader for your executor. Every capability-gated tool is
blocked until a runtime scan proves your executor really exposes the API it needs.

[![CI](https://github.com/Code-Leafy/Roblox-MCP/actions/workflows/ci.yml/badge.svg)](https://github.com/Code-Leafy/Roblox-MCP/actions/workflows/ci.yml)
[![CodeQL](https://github.com/Code-Leafy/Roblox-MCP/actions/workflows/codeql.yml/badge.svg)](https://github.com/Code-Leafy/Roblox-MCP/actions/workflows/codeql.yml)
[![Release](https://img.shields.io/github/v/release/Code-Leafy/Roblox-MCP?label=release)](https://github.com/Code-Leafy/Roblox-MCP/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node](https://img.shields.io/badge/Node-%E2%89%A520-green?logo=node.js)](https://nodejs.org)

</div>

## Why Roblox-MCP

Executor APIs vary wildly between executors and versions — one exposes `decompile`, another
only `getscriptbytecode`, a third `request` under `syn.request`. Roblox-MCP **never assumes**
a function exists:

- `roblox/loader.lua` runs a runtime scan (121-API `typeof` matrix) of the environment it is
  loaded into and reports what is really present and what is missing.
- The bridge caches that capability report; `executor_capabilities` returns it.
- Capability-gated tools check the cached scan **before** dispatching. Missing API (or no scan
  yet) → a structured error explaining exactly what is missing. Nothing is fired blind.

If it wasn't in the scan, it isn't called. That is the whole design.

## Quickstart

Prerequisites: Node.js 20+ (22 LTS recommended), an MCP client (OpenCode, Claude, Cursor, …),
and a Roblox executor that exposes an HTTP function from Luau.

```bash
git clone https://github.com/Code-Leafy/Roblox-MCP.git
cd Roblox-MCP
npm install
npm run build
```

Wire it into your MCP client — copy [`opencode.json.example`](opencode.json.example) and fix
the path to this repo's `dist\server.js` — then paste
[`roblox/loader.lua`](roblox/loader.lua) into your executor once per game session and call
`executor_status` → `executor_capabilities` before any gated tool.

**New here? Follow the step-by-step [User Guide](docs/GUIDE.md).**
Full tool reference: [`docs/reference.md`](docs/reference.md) ·
Releases: [`docs/RELEASE.md`](docs/RELEASE.md) · Security model: [`SECURITY.md`](SECURITY.md)

## Architecture

```
MCP client (OpenCode / Claude / …)
        │  stdio (JSON-RPC, MCP)
        ▼
src/server.ts ── McpServer (139 tools · 7 resources · 3 prompts)
        │
        ▼  in-process
Bridge (src/bridge.ts) ── HTTP on 127.0.0.1:$ROBLOX_MCP_PORT (default 8787)
        │  GET /poll · POST /result · POST|GET /capabilities · GET /loader.lua · GET /health
        ▼
roblox/loader.lua ── pasted into your executor; long-polls, runs jobs, posts results
        ▼
Roblox client (inside the executor's Luau environment)
```

The MCP server and bridge are one process. The loader only ever talks to loopback.

## Highlights

- **139 capability-gated tools** — execute/compile Luau, instance & script exploration,
  decompile + bytecode disassembly, remote spy/shadow/schema learning, corpus harvest &
  search (substring, semantic, constants), reference/call graphs, game profiles with
  history/diff, screenshots, input, watchers, background jobs, undo/rollback.
- **Dynamic tool listing** — `tools/list` only advertises what your connected executor can
  actually run, re-evaluated on every scan/probe (`ROBLOX_MCP_DYNAMIC_TOOLS=0` = static list).
- **Safety surface** — destructive-pattern preflight on `executor_execute` (`warn`/`block`/`off`),
  before/after snapshots with `diff`/`rollback`, API-typo warnings, error hints.
- **Multi-client** — key/alias routing, per-client mocks, duplicate-spawn shim/takeover.
- **Durable state** — profiles, corpus, learned schemas, jobs, shadow events persist under
  `.roblox-mcp/` across restarts (watchers restore stopped, never auto-resumed).
- **Windows host tools** — window list/focus, screenshots & video capture, clipboard bridge,
  graceful Roblox close.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `ROBLOX_MCP_PORT` | `8787` | Loopback bridge port (`127.0.0.1` only). The loader's `BRIDGE_URL` must match. |
| `ROBLOX_MCP_TOKEN` | *(unset)* | Optional shared secret. Set it (and the same token in the loader) so only you can post jobs. See [`SECURITY.md`](SECURITY.md). |
| `ROBLOX_MCP_DEBUG` | *(unset)* | `1` enables bridge poll/job lifecycle logs on stderr. |
| `ROBLOX_MCP_DYNAMIC_TOOLS` | *(on)* | `0` lists every registered tool regardless of scan/probes. |

## Security

The bridge binds to `127.0.0.1` only — but it is a local code-execution service by design:
without a token, any local process can execute Luau in your connected Roblox client.
Set `ROBLOX_MCP_TOKEN`, run only trusted executors, and stop the server when done.
Details: [`SECURITY.md`](SECURITY.md).

## Development

```bash
npm ci
npm run build      # tsc → dist/
npm run typecheck  # tsc --noEmit
npm test           # build + full node:test suite (no live Roblox needed)
```

Contributions welcome — see [`CONTRIBUTING.md`](CONTRIBUTING.md) and [`AGENTS.md`](AGENTS.md)
(the non-obvious repo rules). Releases are cut from `vX.Y.Z` tags; see
[`docs/RELEASE.md`](docs/RELEASE.md) and [`CHANGELOG.md`](CHANGELOG.md).

## License

MIT — see [`LICENSE`](LICENSE). Use at your own risk; only run executors you trust.
