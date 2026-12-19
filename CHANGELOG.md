# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

## [1.0.1] - 2026-12-19

### Added

- Beginner tutorial (`docs/TUTORIAL.md`) for zero-experience users —
  also bundled as `TUTORIAL.md` in every release zip, with a condensed
  how-to-use section in the GitHub release notes.

### Changed

- Example MCP client config renamed to the generic `mcp.example.json`
  (`mcpServers` form for Claude/Cursor/VS Code-style clients); client
  setup docs updated accordingly.
- `START.bat` launcher output reorganized into two labeled, color-coded
  steps — paste the clipboard loader one-liner into your executor and
  Execute, then copy the prompt block into your AI chat (not the
  executor) — plus a closing note that the window can be closed while
  the server keeps running in the background.

## [1.0.0] - 2026-12-19

First stable release of Roblox-MCP.

### Added

- MCP server (`src/server.ts`) exposing **139 tools**, **7 resources**, and
  **3 prompts** over stdio, with a loopback HTTP bridge (`src/bridge.ts`,
  protocol v14) serving the Luau loader at `GET /loader.lua`.
- Runtime capability scanning: the loader reports what the executor really
  exposes (121-API `typeof` matrix) and gated tools refuse to dispatch until
  a scan proves the required API exists — no guessed calls, ever.
- Dynamic, capability-aware tool listing with behavioral probes
  (`executor_selftest`, `executor_tools_status`, `tool_search`), plus the
  `ROBLOX_MCP_DYNAMIC_TOOLS=0` static-listing escape hatch.
- Explorer, DISCOVER, COVERAGE, remote-spy/shadow, script harvest + corpus
  search (substring, TF-IDF semantic, bytecode constants), reference/call
  graphs, game profiles with history/diff, and `game_dump`/`game_brief`
  bundles.
- `executor_execute` safety surface: destructive-pattern preflight
  (`warn`/`block`/`off`), `diff` snapshots, `rollback`, API-typo warnings,
  and error hints.
- Windows host tools (window list/focus/screenshot/video, clipboard bridge
  route, input helpers, graceful Roblox close) and unauthenticated Roblox
  web tools (charts, asset info, server browsing/join).
- Multi-client routing with aliases, background `job_*` registry, `watch_*`
  engine, undo ledger for instance mutations, and debounced durability
  snapshots to `.roblox-mcp/state.json` (watchers restore stopped).
- Security hardening: loopback-only bind, optional `ROBLOX_MCP_TOKEN` shared
  secret on every bridge route, audit log that never records code or secrets.
- Full `node:test` suite (100+ files) covering the bridge, loader jobs,
  tools wiring, probes, corpus, profiles, and security envelope — no live
  Roblox client required in CI.

### Notes

- Host-side tools require Windows (`win32`); executor-side tools run anywhere
  Node + a supporting executor do.
- `npm test` builds first, then runs the suite with Node type-stripping.

[1.0.1]: https://github.com/Code-Leafy/Roblox-MCP/releases/tag/v1.0.1
[1.0.0]: https://github.com/Code-Leafy/Roblox-MCP/releases/tag/v1.0.0
