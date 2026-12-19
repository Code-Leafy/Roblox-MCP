# Security Policy

## Reporting a vulnerability

Please report security issues privately through
[GitHub Security Advisories](https://github.com/Code-Leafy/Roblox-MCP/security/advisories/new)
instead of opening a public issue. You will get an acknowledgement, and a fix
or mitigation plan, before any public disclosure.

Do not include live bridge tokens, harvested game data, or another user's
machine paths in a report.

## Threat model (read this before running it)

Roblox-MCP is a **local code-execution service by design**:

- The MCP server talks to your MCP client over stdio.
- The bridge (`src/bridge.ts`) binds to `127.0.0.1` only — it is never exposed
  to the network. The Luau loader in `roblox/loader.lua` polls it from inside
  your Roblox client.
- `executor_execute` runs arbitrary Luau in the connected client. That is the
  feature, not a bug: **any local process that can reach the bridge without a
  token can execute code in your Roblox session.**

Hardening built in:

- **Optional shared-secret token.** Set `ROBLOX_MCP_TOKEN` (server) and the
  same token in the loader; every bridge request must then send
  `x-roblox-mcp-token`, or it gets `401`. The generated token file under
  `.roblox-mcp/` is git-ignored and must never be committed.
- **Loopback only.** No `0.0.0.0` bind, no CORS surface for remote pages.
- **Capability gating.** Executor-dependent tools are blocked until a runtime
  scan proves the API exists (`gate()` in `src/tools.ts`) — nothing is guessed
  at the client.
- **Preflight scanning.** `executor_execute` statically flags destructive
  patterns (`game:Destroy`, `os.exit(`, `:Kick(`, …) and can refuse to dispatch
  with `preflight_: "block"`. This is a heuristic, **not a sandbox**.
- **Audit-safe logging.** The security audit log never records raw code, typed
  text, remote arguments, secrets, or file contents.

## Operator guidance

- Set `ROBLOX_MCP_TOKEN` on shared or multi-user machines.
- Run only loaders/executors you trust — the loader executes with your
  executor's full privileges inside the game client.
- Stop the server when you are done (`STOP.bat` on Windows, or end the MCP
  session). Do not leave it running unattended.
- Keep the executor/loader updated to the same release as the server; protocol
  mismatches are reported, and stale loaders must be re-pasted.

## Supported versions

| Version | Supported |
| --- | --- |
| 1.x | Yes |
| < 1.0 | No |
