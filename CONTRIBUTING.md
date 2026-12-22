# Contributing

Thanks for contributing to Roblox-MCP. This guide is the short version —
[`AGENTS.md`](AGENTS.md) has the repo-specific rules that keep the build green.

## Setup

```bash
git clone https://github.com/Code-Leafy/Roblox-MCP.git
cd Roblox-MCP
npm ci            # or: npm install
npm run build
npm test
```

Requires Node.js 22+ (developed and CI-tested on Node 22 and 24, Windows). Host-side
tools are Windows-only; the test suite mocks host execution, so no live Roblox
client is needed to run tests.

## Workflow

1. Branch from `main`: `feat/<short-name>`, `fix/<short-name>`, `docs/<name>`.
2. Make the smallest change that fixes/implements one thing.
3. Run `npm run build && npm test` — both must pass.
4. Commit with [Conventional Commits](https://www.conventionalcommits.org/):
   `feat(server): …`, `fix(bridge): …`, `docs: …`, `test: …`, `chore: …`.
   Subject line ≤ 80 chars, imperative mood, no trailing period.
5. Open a pull request using the PR template: what changed, why, and exactly
   what you ran to verify it (command + result).

## Rules that break things if ignored

- Edit `src/`, never `dist/` — `dist/` is build output (git-ignored).
- **Never guess an executor API.** Every gated tool must go through the
  capability scan/`gate()` in `src/tools.ts`, and any new tool needs a
  `TOOL_REQUIREMENTS` entry in `src/probe/requirements.ts`.
- The bridge wire protocol is versioned on **both** sides:
  `BRIDGE_PROTOCOL_VERSION` in `src/bridge.ts` and `PROTOCOL_VERSION` in
  `roblox/loader.lua`. Bump both together when the wire format changes.
- No secrets, tokens, absolute machine paths, or harvested game data in
  commits. Runtime state lives in `.roblox-mcp/` and is git-ignored.
- Tests live in `test/` (`node:test`). New behavior gets a test; the
  tool-count drift test fails loudly if the registered surface changes.

## Reporting bugs

Use the bug template: MCP client + OS, Node version, executor name (from
`executor_capabilities`), exact error, and the smallest reproduction. Redact
tokens and personal paths before pasting logs.
