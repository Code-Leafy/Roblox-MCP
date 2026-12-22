# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

## [1.0.4] - 2026-12-22

### Changed

- Node.js 22+ is now required (Node 20 is end-of-life). `package.json`,
  `.nvmrc`, CI, `START.bat`, and the docs agree on the same minimum.
- Lint is warning-free: dead stores flagged by `no-useless-assignment` and
  `prefer-const` were removed across the source.
- Comment cleanup across TypeScript, Luau, and tests: decorative separator
  banners, ticket labels, and change narration removed; broken research
  citations repaired. No behavior change.

### Added

- Protocol parity test: `BRIDGE_PROTOCOL_VERSION` in the bridge and
  `PROTOCOL_VERSION` in the loader can no longer drift apart silently.
- Product version parity test across `package.json`, the MCP server
  identity, and the shim client identity.
- Coverage gate: `npm run test:coverage` runs the built-in Node coverage
  with thresholds and is wired into CI.
## [1.0.3] - 2026-12-22

### Added

- AI-assistance tool waves (Epic 1): function-handle inspection (function_info/constants/protos, script_decompile by closure), script sessions (script_session_start/stop/list), genv_get/genv_set with loader-internal key denial, hook_inventory, players_snapshot, workspace_raycast, mouse_move/mouse_button, screen_to_world, typed wrappers over existing loader handlers (module_dump/modules_list/gui_buttons/nil_instances/gethui_tree), deep report-only probe.hooks_liveness, cookbook dev-loop recipes.
- Coverage wave (Epic 2): http_request, server-side file_read/file_write/file_list over host VFS, fire family + replicatesignal (mutating tier), teleport_queue_write, clipboard_read/write, crypt_op, getinstances/getloadedmodules/getrunnablescripts, compareinstances, identifyexecutor; bridge-backed file/HTTP polyfills; capabilities registry expanded 74 -> 130 canonical entries.
- Work at Pizza Place reverse-engineering research (docs/research/work-at-pizza-place/): bootstrap, service/script/remote/jobs maps, Frost cross-check, synthesis index and ranked MCP interview backlog.

### Changed

- Tool surface: **177 registered / 89 listed / 88 gated**. Wire protocol remains v14 (additive job kinds/results only).
- Economy: game_tree_render fetch-once cache, top-10 tool description trims, tool_search hit truncation, executor_execute 200k string bound tools-side, loader console gap honesty (firstSeq/droppedCount) and unknown-job-kind error codes.

### Fixed

- Loader ambiguous-syntax closure starts (`;(function()` at Epic1/Epic2 sections) that strict parsers (Frost) could swallow as call arguments so handler sections never registered.
- search_gc upvalueContains false-value filtering; crypt_op nested-args op resolution; workspace_raycast silent-unfiltered paths (filter container typing, RaycastParams/FilterType availability) now typed errors; descendants-fallback cap honesty; screenshot base64 mime/byteLength; module_dump bridge-timeout grace so abandonedThread result is reachable; mouse_button validation/normalization.
- Loader transport excludes polyfill bridge-request implementation (bridge traffic can no longer recurse through /proxy/http to rejected loopback hosts).

## [1.0.2] - 2026-12-20

### Added

- Built-in binary saveinstance: `saveinstance_export` serializes any
  subtree to a Studio-openable `.rbxl`/`.rbxm` inside the client (verified
  on a 153k-instance place), with Content and AttributesSerialize,
  Terrain classic grids, and decompiled script sources carrying
  Roblox-MCP attribution. `saveinstance_retrieve` is binary-safe and
  can recompress chunks with LZ4 (measured 59 MB -> 9.5 MB).
- Bytecode readings: scripts that fail decompilation embed their raw
  bytecode (hash-deduped, `roblox-mcp-bc-b64/v1`) inside the placeholder,
  so nothing is lost — live full-place coverage 99.91% of failures with
  0.0021% plain placeholders. New `saveinstance_bytecode_extract` tool
  recovers the bytecode host-side as `.luac` sidecars.
- Version announcements: the anchored `LOADER_VERSION` is parsed by the
  bridge at serve time and sent as headers; pasted loaders compare and
  announce once when either side is newer (plus a token-free GitHub
  main check) instead of erroring. `START.bat` banners when a newer
  GitHub release exists and stays silent offline.

### Fixed

- Script capture: bounded drain-wait replaces the orphan-gate
  placeholder skip (eliminates all-placeholder windows), template-key
  dedupe with raced verify, negative caching, retry ladder that
  decompiles from captured bytecode, split timeout reasons with
  duration histograms. Loader core: nil-property normalization, real
  yields, phantom-partial guard, grep paths, shutdown lifecycle.
- Typed empty/error semantics for partial results and empty stores;
  honest polyfill-vs-native capability reporting and gate pins;
  function-key map extended to F24.
- UniqueId/HistoryId omission option and real SSTR MD5 hashing in the
  serializer (zero-hash fallback retained when unprovable).

### Changed

- Tool surface: **140 registered / 77 listed / 63 gated**. Wire
  protocol remains v14 (additive headers/counters only).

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

[1.0.4]: https://github.com/Code-Leafy/Roblox-MCP/releases/tag/v1.0.4
[1.0.3]: https://github.com/Code-Leafy/Roblox-MCP/releases/tag/v1.0.3
[1.0.2]: https://github.com/Code-Leafy/Roblox-MCP/releases/tag/v1.0.2
[1.0.1]: https://github.com/Code-Leafy/Roblox-MCP/releases/tag/v1.0.1
[1.0.0]: https://github.com/Code-Leafy/Roblox-MCP/releases/tag/v1.0.0
