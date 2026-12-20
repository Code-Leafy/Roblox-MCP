# Releases

Roblox-MCP versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html):
breaking wire/tool changes bump major, new tools minor, fixes patch.

## Cutting a release (maintainers)

1. Update the version in all three places and keep them in sync:
   - `package.json` (`"version"` — then run `npm install` to sync `package-lock.json`)
   - `src/server.ts` (`new McpServer({ name: "roblox-mcp", version: "…" })`)
   - `src/multi/mcpShim.ts` (shim client versions)
2. Add a dated entry at the top of [`CHANGELOG.md`](../CHANGELOG.md) under the
   new version, following Keep a Changelog (`Added`/`Changed`/`Fixed`/…).
3. Verify everything: `npm run build && npm test`.
4. Commit: `chore(release): vX.Y.Z` (conventional, scoped).
5. Tag and push — the release workflow does the rest:

   ```bash
   git tag -a vX.Y.Z -m "Roblox-MCP vX.Y.Z"
   git push origin main vX.Y.Z
   ```

6. `.github/workflows/release.yml` runs the test suite on `windows-latest`,
   builds (`tsc` → `dist/`), packages the **whole repository** at the tag with
   `git archive` into `roblox-mcp-vX.Y.Z.zip`, and
   publishes (or idempotently updates) a GitHub Release for the tag with a
   `## Changelog` section (commits since the previous tag, linked by hash) and
   a `Full Changelog` compare link, plus the zip attached.

## v1.0.0 — first stable release (2026-12-19)

See [`CHANGELOG.md`](../CHANGELOG.md) for the full entry. Highlights:

- 139 MCP tools, 7 resources, 3 prompts over stdio; loopback HTTP bridge
  (protocol v14) serving the Luau loader.
- Runtime capability scan + gated dispatch: no guessed executor calls.
- Dynamic capability-aware tool listing with behavioral probes and the
  `ROBLOX_MCP_DYNAMIC_TOOLS=0` escape hatch.
- Game exploration, script corpus search (substring / semantic / constants),
  reference & call graphs, remote shadow/schema learning, profiles with
  history/diff.
- Windows host tools, Roblox web tools, multi-client routing, background
  jobs, watchers, undo ledger, durability snapshots.
- Optional bridge token (`ROBLOX_MCP_TOKEN`), loopback-only bind,
  destructive-pattern preflight on `executor_execute`.

### Upgrading to v1.0.0

From a pre-release checkout: `git pull`, `npm install`, `npm run build`,
restart your MCP client, and re-paste `roblox/loader.lua` into your executor
once per session. If you previously ran without a token, consider setting
`ROBLOX_MCP_TOKEN` now (see [`SECURITY.md`](../SECURITY.md)).
