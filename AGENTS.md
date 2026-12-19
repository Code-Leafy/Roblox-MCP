# Working in this repo

An MCP (Model Context Protocol) server that lets an MCP client drive a Roblox
client running an executor, through a loopback-only HTTP bridge
(`src/bridge.ts`, `127.0.0.1:$ROBLOX_MCP_PORT`) and a Luau loader
(`roblox/loader.lua`) pasted into the executor. Read `README.md` first, then
`docs/GUIDE.md` (user guide) and `docs/reference.md` (full tool reference).

## Commands

```
npm ci                 # install exact deps
npm run build          # tsc -> dist/ (never edit dist/ by hand)
npm test               # build + full node:test suite in test/ (no live client)
npm run typecheck      # tsc --noEmit
node scripts/bench-bridge.mjs   # bridge throughput bench (optional)
```

## Rules that break the build if you ignore them

1. **No guessing executor APIs.** Executor surfaces vary wildly. The loader
   runs a runtime scan; `gate()` in `src/tools.ts` blocks gated tools until
   the cached scan proves an API exists. If it was not in the scan, it is not
   called.
2. **Every new tool needs a `TOOL_REQUIREMENTS` entry**
   (`src/probe/requirements.ts`: kind, platform, capability any-of groups,
   probe ids). An unregistered tool never toggles with dynamic listing.
3. **The wire protocol is versioned on both sides.**
   `BRIDGE_PROTOCOL_VERSION` in `src/bridge.ts` and `PROTOCOL_VERSION` in
   `roblox/loader.lua` must bump together. Mismatch is warn-only by design.
4. **Host tools are `win32`-only** (`src/host/windows.ts`). On other platforms
   they stay unlisted and return `unsupported_platform` — no fallback host
   implementation.
5. **Never commit secrets or machine state.** `.roblox-mcp/` (token, corpus,
   profiles, durability snapshot), your local MCP client config (absolute paths), and
   `dist/` are git-ignored. No absolute user paths in source, tests, or docs.
6. **Probes are side-effect-bounded** (see `src/probe/probes.ts`): presence
   tier is `typeof` reads only — never install a hook, fire a remote, send
   real input, or touch the clipboard to "test" a capability.

## Where to change what

| Task | File |
| --- | --- |
| MCP entrypoint, wiring, durability restore | `src/server.ts` |
| Tool surface (139 tools, gating, resources, prompts) | `src/tools.ts` |
| Loopback bridge, jobs, protocol version | `src/bridge.ts` |
| Capability resolution from scans | `src/capabilities.ts`, `capabilities.json` |
| Probe suite + dynamic listing rules | `src/probe/` |
| Windows host (windows, input, screenshot, clipboard) | `src/host/` |
| Corpus, profiles, shadow store, watchers, jobs, undo | `src/multi/`, `src/analyze/` |
| Luau loader running inside the executor | `roblox/loader.lua` (+ `roblox/polyfills.lua`) |

## Before you say it works

`npm test` proves the Node side (bridge, tools, resolver, loader statics).
It does not prove behavior inside a live Roblox client. Say what you checked,
and say what you did not.
