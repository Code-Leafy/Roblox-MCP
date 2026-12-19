# Bridge protocol changelog

The wire protocol **version stays `"14"`** (`BRIDGE_PROTOCOL_VERSION` /
`X-Roblox-Mcp-Protocol`). Everything below is **additive only**: new response
fields and headers, new rejection behavior for requests that were previously
accepted unsafely. No existing field, header name, route, or job kind changed.

## "14" — additive auth / handshake hardening (no bump)

### Handshake (additive)

`GET /health` and `GET`/`POST /capabilities` responses (and the
`X-Roblox-Mcp-Protocol` response-header family on poll/log/health/capabilities)
now also carry:

| Field / header | Meaning |
|---|---|
| `authMode` / `X-Roblox-Mcp-Auth-Mode` | `"token"` when a bridge token is active (always, now) |
| `features[]` / `X-Roblox-Mcp-Features` | Feature flags: `per-session-token`, `host-origin-validation`, `loopback-loader-token-distribution`, `takeover-identity-proof`, `client-offline-rejection`, `loader-reconnect-backoff`, `additive-handshake` |
| `changelog[]` / `X-Roblox-Mcp-Changelog` | Per-version change entries (this document, machine-readable) |

`/health` additionally carries identity fields for single-instance takeover:
`pid`, `lockNonce`, `tokenHash` (sha256 of the active token).

### Per-session token

- If `ROBLOX_MCP_TOKEN` is set, it is used as-is (env override preserved;
  deterministic for tests/deployments).
- Otherwise the bridge generates a random token per bridge process and, on
  successful bind, persists it to `.roblox-mcp/bridge-token` under the
  anchored state dir. It is removed on graceful stop when still current.
- Every route (including `/health`) requires a timing-safe
  `x-roblox-mcp-token` match when a token is active. Header name is frozen.
- Sole exception: `GET /loader.lua` for loopback non-browser requests (see
  below) is the distribution channel for the token itself.

### Loader token distribution

- The on-disk `roblox/loader.lua` contains the placeholder
  `__ROBLOX_MCP_BRIDGE_TOKEN__` and no secret.
- The bridge substitutes the active token into the copy served by
  `GET /loader.lua` only, and only after Host/Origin/remote validation
  passes (loopback, non-browser). The loader sends the substituted token as
  `x-roblox-mcp-token` on every request.
- A raw pasted loader presents no token, fails closed with
  `401 {code:"unauthorized", hint:"fetch the served loader from GET /loader.lua …"}`,
  and the loader logs the same re-fetch hint once from its poll loop.

### Host / Origin validation (before auth, all routes)

- `Host` must be exactly `127.0.0.1:<port>` or `localhost:<port>`.
- Any `Origin` header, or `Sec-Fetch-Site: cross-site` / `same-site`, is
  rejected: `403 {code:"browser_origin_rejected", error:"browser_origin_rejected"}`.
  (Roblox executor `request()` sends neither.)
- Non-loopback remote addresses are rejected (`403 non_loopback_rejected`).

### Takeover hardening

`takeoverFromLockHolder` now proves lock-holder identity before terminating
anyone: the probed `/health` (authenticated with the env token or the token
file) must corroborate the lockfile `pid` and, when present, `nonce` /
`tokenHash`. An unauthenticated or web-originated duplicate gets no identity
proof, refuses takeover, and exits cleanly (code 0) instead of killing the
holder. The `server.ts` retry-rounds shape is unchanged; the lockfile now
also records `nonce` and `tokenHash`.

### Crash / reconnect

- Bridge: pending jobs for a session that is TTL-pruned **or** merely offline
  (past `offlineAfterMs`) are rejected promptly with `client_offline` instead
  of hanging until their job timeout.
- Loader: the poll loop uses capped exponential backoff with jitter
  (1s → 30s cap) on transport/server failures, re-POSTs `/capabilities`
  after the first successful poll following a failure stretch, and logs a
  re-fetch-`/loader.lua` hint once on `401`.
