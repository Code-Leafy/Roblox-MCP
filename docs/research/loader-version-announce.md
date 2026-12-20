# Loader version announcements — frozen design for B1/B2

Status: DESIGN ONLY (this file). No code changed by this cell. Offline work:
nothing here was exercised against a live Roblox client.

Cell: `roblox-mcp-8bybl8-mxvwc5z33lw` · Epic: `roblox-mcp-8bybl8-mxvwc5yu596`

Goal: a user who pasted the GitHub bootstrapper one-liner, re-pasted a stale
local loader, or updated only one side (files vs. running server) sees one
clear "new version available" announcement with the exact fix (re-paste /
restart server / `git pull`), instead of silent staleness or breakage — and
the running session keeps working. Announcements are advisory only: they
never block, reject, or alter jobs.

---

## 0. Evidence base (what exists today, verified by reading)

| Fact | Location |
| --- | --- |
| Wire protocol is the string `"14"` on both sides; mismatch is warn-only | `roblox/loader.lua:1189` `local PROTOCOL_VERSION = "14"`; `src/bridge.ts:217` `BRIDGE_PROTOCOL_VERSION = "14"` |
| Loader sends `X-Roblox-Mcp-Protocol` on every request | `loader.lua:1321` in `httpRequest` |
| Loader reads response headers case-insensitively, tolerates array-wrapped values | `loader.lua:1363` `headerGet(headers, name)` |
| Protocol mismatch announces once (`STATE.protocolWarned`, set before printing), then one-shot self-update may fetch `/loader.lua` | `loader.lua:12876-12947` (warn at `:12884-12887`) |
| Announce channel pattern: `pcall(_origPrint, msg)` **and** `pcall(function() appendConsole("warn", msg) end)` | `loader.lua:12886-12887` (same shape at `:12989-12990`, `:12942-12943`) |
| `_origPrint` is the captured original `print` (loader overrides `print`/`warn` with a ring-buffer wrapper) | `loader.lua:71`, wrappers at `:1494-1514` |
| `appendConsole(level, ...)` buffers to `STATE.console` and best-effort POSTs `/log` | `loader.lua:1406-1439` |
| `spawnThread(fn)` = `task.spawn` with fallbacks, never throws to caller | `loader.lua:505-518` |
| Load banner prints via `_origPrint` in `bootstrap()` | `loader.lua:13068-13072` |
| Bridge advertises protocol + additive handshake via `protocolHeaders()` on `/loader.lua`, `/poll` (200 **and** 204), `/log`, `/capabilities` | `src/bridge.ts:1896-1904`, used at `:2177`, `:2323`, `:2347-2348` |
| `GET /loader.lua` serves the on-disk file with token+port substitution in the served copy only | `src/bridge.ts:2149-2179` |
| Idle first poll can wait `POLL_MS = 10_000` before the 204 (with headers) is sent | `src/bridge.ts:549`, `:2355` |
| Bootstrapper fetches the **bridge-served** loader (`GET /loader.lua`), never the raw GitHub loader; prints attribution, `loadstring`s, runs | `roblox/bootstrapper.lua:39-68` |
| Bootstrapper failure is a hard `error(...)` telling the user to start the server | `roblox/bootstrapper.lua:54-57` |
| Loader `httpRequest` **always injects `x-roblox-mcp-token`** when a token exists | `loader.lua:1315-1317` — see §4 security rule |
| `package.json` version is `1.0.1`; `src/server.ts:115` hardcodes `"1.0.1"` again for `McpServer` | `package.json:3`, `src/server.ts:115` |
| Loader `STATE.version = "1.0.0"` exists but is referenced nowhere else | `loader.lua:380` (single grep hit) |
| `START.bat`: build → start server if port 8787 free → copy one-liner to clipboard → cyan `SERVER RUNNING` box → STEP 1/2 instructions → `pause`. ESC colour var captured at line 15 | `START.bat:1-37` |
| GUIDE update flow is `git pull` → `npm install` → `npm run build` → restart → re-paste; releases are `vX.Y.Z` tags | `docs/GUIDE.md:127-135` |
| Tests are `node:test`, loader tests are static source pins (`loader-round2-static`, `loader-selfupdate-static`); no Luau interpreter in the suite | `test/loader-selfupdate-static.test.ts` et al. |

---

## 1. `LOADER_VERSION` — single source of truth, in `loader.lua`

### 1.1 Frozen decisions

- **Constant:** `local LOADER_VERSION = "1.0.1"` in Luau, `LOADER_VERSION`
  in prose below.
- **Initial value: `"1.0.1"`** — deliberately equal to `package.json:3`
  today, so a fresh install is the *equal/silent* case (§3), never a false
  announcement on first run.
- **Placement:** immediately **above** the `PROTOCOL_VERSION` line
  (`loader.lua:1186-1189`, client-identity section), with a two-line
  why-comment. Rationale: it is the second wire-identity constant, sits next
  to its sibling, and existing static pins already slice around that area
  (`test/loader-round2-static.test.ts:37-43`).
- **Bridge must NOT duplicate the value.** No `LOADER_VERSION = "1.0.1"`
  string literal may be added to `src/`. The bridge **parses** the value
  from `roblox/loader.lua` at serve time (§2). A duplicated literal that
  drifts is exactly the failure this feature exists to announce.

### 1.2 Parse anchor (exact, frozen)

The definition line, character-for-character in shape:

```lua
local LOADER_VERSION = "1.0.1" -- ROBLOX_MCP_LOADER_VERSION
```

- Bridge (TypeScript) anchor regex — first match wins:

  ```ts
  /local LOADER_VERSION\s*=\s*"(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)"\s*--\s*ROBLOX_MCP_LOADER_VERSION/
  ```

  Exported from `src/bridge.ts` as `parseLoaderVersion(text: string): string | null`
  returning capture group 1, or `null` when absent/malformed.
- Loader (Luau, for the GitHub body in §4) anchor pattern — same line:

  ```lua
  local gh = string.match(body, 'local LOADER_VERSION%s*=%s*"([^"]+)"%s*%-%-%s*ROBLOX_MCP_LOADER_VERSION')
  ```

  The captured string is then passed through the §3.1 validator; a capture
  that fails validation is treated as "no version found" (silent).

Why a trailing anchor comment instead of matching the bare assignment:
prose mentions (`STATE.version`, docs strings, this file) can never match;
the bridge's existing anchored-substitution precedent
(`bridge.ts:2158-2166`, token needle) shows bare `indexOf` matching is the
fragile option in this codebase. The anchor token is part of the line by
frozen contract — B1 must not "simplify" it away.

### 1.3 Bump-on-release rule (frozen)

> Every release that changes `roblox/loader.lua` bumps `LOADER_VERSION` in
> the **same commit** as the `package.json` version bump, **to the new
> `package.json` version**. The loader tracks the release train; it does not
> carry an independent semver.

Consequences, all intended:

- `LOADER_VERSION == package.json version` in every release ⇒ fresh
  installs compare *equal* ⇒ silent.
- A loader-only hotfix that does not bump `package.json` must still bump
  `LOADER_VERSION` (patch) and note the divergence in the commit/PR body;
  §6 test 1.2 (loader anchor == `package.json` version) will fail until
  `package.json` catches up — that red test is the tripwire working, not a
  reason to split the two versions permanently.
- `STATE.version = "1.0.0"` (`loader.lua:380`) is **not** touched by
  B1 (existing pins may reference it; it is read by nothing). B1 instead
  adds, next to `STATE.clientKey = CLIENT_KEY` (`loader.lua:1284`):

  ```lua
  STATE.loaderVersion = LOADER_VERSION
  ```

  (Assignment must live after `:1189`; `STATE` is constructed at `:378`
  before the constant exists.) Removing/aliasing `STATE.version` is a
  follow-up wish (§7), not B1 scope.

---

## 2. Bridge channels — headers only, protocol stays `"14"`

### 2.1 Pick: response headers (primary and only channel in B1/B2)

Add exactly two headers, both produced in the existing
`protocolHeaders()` (`src/bridge.ts:1896-1904`), so every route that
already advertises the protocol advertises versions too — including
`GET /loader.lua` (`:2177`), poll 200 (`:2323`, `:2347`) and poll 204
(`:2348`):

| Header | Value | Source |
| --- | --- | --- |
| `X-Roblox-Mcp-Loader-Version` | e.g. `1.0.1` | Parsed from `roblox/loader.lua` anchor (§1.2) |
| `X-Roblox-Mcp-Server-Version` | e.g. `1.0.1` | `package.json` `"version"`, read at runtime (§2.2) |

Exported constants next to `PROTOCOL_HEADER` (`bridge.ts:218`), following
the house naming pattern:

```ts
export const LOADER_VERSION_HEADER = "X-Roblox-Mcp-Loader-Version";
export const SERVER_VERSION_HEADER = "X-Roblox-Mcp-Server-Version";
```

**`GET /version` is rejected for B1/B2** (may be revisited later, §7):

1. The loader already reads poll response headers (`headerGet`,
   `loader.lua:1363`) — a header costs **zero new executor requests**,
   while `/version` would need a new request from inside the executor.
2. `/version` would need an auth decision (token-exempt like the
   `/loader.lua` bootstrap exception at `bridge.ts:2078`, or
   token-gated — in which case a stale-token loader could never read it).
   Headers inherit whatever route the loader already reached.
3. The poll-200 body **is the job JSON** — version fields must not be
   added there. Headers keep the job payload untouched.
4. One mechanism to test, not two. `X-Roblox-Mcp-Server-Version` already
   gives humans/`curl /poll` the diagnostics a `/version` body would.

### 2.2 Value production (frozen)

- **Loader version:** `parseLoaderVersion()` over the loader text.
  - On `GET /loader.lua`: parse the exact text being served (post
    token/port substitution — substitution never touches the anchor line)
    and **store it as the cached value**, so the served response and later
    polls agree even if the file was edited after server start.
  - On all other routes: the cached value, computed lazily on first
    `protocolHeaders()` call from `loaderPath()` (`bridge.ts:1920-1922`),
    frozen for the process lifetime thereafter. Deliberate: the poll
    value describes the loader snapshot the running server process loaded,
    so "files updated on disk, server not restarted" correctly reads as
    *loader-newer* (§3) with the restart-server advice.
  - Unparseable/missing file ⇒ header **omitted** (degrade silent, §2.3).
- **Server version:** read `package.json` at runtime (never a TS literal —
  `src/server.ts:115`'s existing hardcode is pre-existing drift, §7, out of
  B1 scope). Candidate paths mirror `assetPath()` (`bridge.ts:1928-1939`):
  `../../package.json`, `../package.json`, `<cwd>/package.json`,
  `<cwd>/../package.json`, first existing wins; parse JSON, take
  `.version`, validate against
  `/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/`; cache for
  process lifetime (a server restart is exactly when it must refresh).
  Unreadable/malformed ⇒ header omitted.
- **Additive handshake bookkeeping:** append `"loader-version-announce"`
  to `BRIDGE_FEATURES` (`bridge.ts:226-234`) and one bullet to the `"14"`
  entry of `PROTOCOL_CHANGELOG` (`bridge.ts:237-249`). The
  `X-Roblox-Mcp-Changelog` header derives its count from
  `changes.length` (`bridge.ts:1902`), so no count literal is edited by
  hand — but B1 must grep for tests pinning the exact features string or
  `14:Nchanges` count and update them in the same commit.
- **Protocol stays `"14"`:** `BRIDGE_PROTOCOL_VERSION` and loader
  `PROTOCOL_VERSION` are untouched. Headers are additive, the same class
  as the existing auth-mode/features headers.

### 2.3 Degrade-silent contract

- Old bridge (no headers) + new loader: `headerGet` returns `nil` ⇒
  bridge check skipped entirely; GitHub check (§4) still runs. No error,
  no log line.
- Old loader + new bridge: the old loader never reads these headers
  (`headerGet` is only called for `X-Roblox-Mcp-Protocol`,
  `loader.lua:12876`); unknown response headers are copied into the
  normalized table (`loader.lua:1341-1345`) and ignored. Zero behaviour
  change.
- Malformed header value (any source): §3.1 validator returns `nil` ⇒
  silent. A version header must never be able to break a session.

---

## 3. Loader compare + announce

### 3.1 Grammar and compare (frozen)

`compareLoaderVersions(a, b) -> -1 | 0 | 1 | nil`
(negative = `a` older; `nil` = either side malformed/unusable).
Separate helper from `parseProtocolInt` (`loader.lua:1195-1204`) — that
helper collapses `"1.0.1"` to `1` and would make `1.0.1` vs `1.0.2`
compare equal. Do not reuse it. Placement: directly after
`parseProtocolInt` (pure string/`tonumber` work, all helpers it needs —
`trimString`, `tostringSafe` — are already in scope there).

Validation/parsing steps, in order (Luau patterns have no grouped
alternation, so suffixes are stripped stepwise — B1 implements exactly
these steps, not a single mega-pattern):

1. Both inputs must be strings; `s = trimString(v)`; empty ⇒ `nil`.
2. Strip one leading `v` if present (`"v1.2.3"` ≡ `"1.2.3"`).
3. Build metadata: if `s` contains `+`, everything after the first `+`
   must match `^[A-Za-z0-9%.%-]+$` (non-empty), else `nil`; drop it.
4. Prerelease-ish suffix: if `s` contains `-`, everything after the first
   `-` must match `^[A-Za-z0-9%.%-]+$` (non-empty), else `nil`; drop it.
   **The suffix is validated but ignored for ordering** — frozen
   deviation from strict semver precedence. Justification: releases are
   plain `vX.Y.Z` tags (`docs/GUIDE.md:133-134`); there is no prerelease
   channel, and `1.0.1-beta` vs `1.0.1` must not suppress (or trigger) an
   announcement. Documented deviation, pinned by vectors below.
5. Core must match `^(%d+)%.(%d+)%.(%d+)$`; each component at most
   **6 digits** (longer ⇒ `nil`; avoids float-precision nonsense in
   Luau `tonumber`); leading zeros allowed (`01.02.003` ≡ `1.2.3`).
6. Compare major, then minor, then patch numerically (`1.10.0 > 1.9.9`).

Test vectors (frozen — §6 mirrors these):

| a | b | result |
| --- | --- | --- |
| `1.0.1` | `1.0.1` | 0 |
| `1.0.2` | `1.0.1` | 1 (bridge/GitHub side newer) |
| `1.0.0` | `1.0.1` | -1 (running loader newer) |
| `2.0.0` | `1.9.9` | 1 |
| `1.10.0` | `1.9.9` | 1 (numeric, not lexical) |
| `v1.2.3` | `1.2.3` | 0 |
| `1.2.3-beta.1` | `1.2.3` | 0 (suffix ignored) |
| `1.2.3+build.5` | `1.2.3` | 0 |
| `1.2.3-rc` | `1.2.4` | -1 |
| `01.02.003` | `1.2.3` | 0 |
| `" 1.2.3 "` (spaces) | `1.2.3` | 0 (trimmed) |
| `` (empty), `1.2`, `1.2.3.4`, `a.b.c`, `1..3`, `1.2.x`, `v1`, `1.2.3-`, `1.2.3-alpha_1`, `1234567.0.0`, `nil`, `42` (number) | `1.2.3` | `nil` (malformed ⇒ silent) |

### 3.2 STATE fields (frozen)

Added to the `STATE` literal next to `protocolWarned` (`loader.lua:392-394`):

```lua
loaderVersionAnnounced = false,      -- version announce already fired (bridge OR GitHub)
loaderVersionBridgeVerdict = nil,    -- nil | "newer" | "older" | "equal" (first bridge header seen)
```

Plus `STATE.loaderVersion = LOADER_VERSION` (§1.3). **Not** persisted to
`getgenv` (unlike the protocol self-update guard at `loader.lua:395-399`):
announce-once is per loader session. A takeover reload is a new session
and may announce once again — correct, because the user just pasted again.

### 3.3 Announce helper (frozen shape)

One helper, placed **after** `appendConsole`/`installConsoleOverrides`
(after `loader.lua:1514`) so the locals it closes over are in scope —
Luau locals must be declared before use:

```lua
local function announceLoaderVersion(msg)
  if STATE.loaderVersionAnnounced then return end
  STATE.loaderVersionAnnounced = true          -- set BEFORE printing (protocolWarned precedent, :12882)
  pcall(_origPrint, msg)
  pcall(function() appendConsole("warn", msg) end)
end
```

No bare `print` (would recurse through the override at `:1496` and
double-append). Every message is a single line starting
`"[roblox-mcp] "` — the existing log/ring channel.

### 3.4 Bridge check (in `pollLoop`, sibling to the protocol check)

Insertion point: inside the existing
`if type(resp) == "table" and type(resp.Headers) == "table"` block
(`loader.lua:12873`), **after** the protocol-mismatch `if` closes
(`:12947`), as an independent sibling `if`. The existing protocol
announce is retained verbatim and stays first (it signals possible
breakage; the version announce is advisory — both may fire on the same
poll when a release changed both, each once, over separate flags).

```lua
local srvLoader = headerGet(resp.Headers, "X-Roblox-Mcp-Loader-Version")
if srvLoader ~= nil and STATE.loaderVersionBridgeVerdict == nil then
  local cmp = compareLoaderVersions(srvLoader, LOADER_VERSION)  -- +1 = bridge serves newer
  if cmp ~= nil then
    STATE.loaderVersionBridgeVerdict = cmp > 0 and "newer" or (cmp < 0 and "older" or "equal")
    if cmp > 0 then
      announceLoaderVersion("[roblox-mcp] New loader version available: you are running loader "
        .. LOADER_VERSION .. ", this server serves loader " .. srvLoader
        .. ". Your session keeps working; re-paste the bootstrapper one-liner (or rerun START.bat to copy it): loadstring(game:HttpGet(\"https://raw.githubusercontent.com/Code-Leafy/Roblox-MCP/main/roblox/bootstrapper.lua\"))()"
        .. " Releases: https://github.com/Code-Leafy/Roblox-MCP/releases")
    elseif cmp < 0 then
      announceLoaderVersion("[roblox-mcp] Loader " .. LOADER_VERSION
        .. " is newer than the loader this server serves (" .. srvLoader
        .. "); restart the server (STOP.bat, then START.bat) or update it (git pull + npm run build)"
        .. " - protocol unchanged, session keeps working.")
    end
  end
end
```

Rules baked into the shape above:

- **Evaluate once:** guarded on `loaderVersionBridgeVerdict == nil`, so
  the compare runs on the first poll carrying the header ("on attach")
  and never again this session. Equal ⇒ verdict recorded, no message,
  and crucially `loaderVersionAnnounced` stays `false` so §4 may still
  announce a GitHub-newer version.
- **Malformed header** (`cmp == nil`): verdict stays `nil`, nothing
  prints. (A later well-formed header could still register — acceptable;
  headers are bridge-generated and consistent within a process.)
- **`X-Roblox-Mcp-Server-Version` is display-only:** if B1 reads it at
  all, it may only be interpolated into the message text (e.g.
  `", server 1.0.2"`); it is **never** an input to the compare. (Simplest
  compliant B1: don't read it in the loader at all.)
- No I/O, no fetch, no `spawnThread` here — two `headerGet`/`tonumber`
  comparisons on the poll thread. The check can never break or slow the
  poll loop; the protocol self-update fetch (§0) is untouched.

### 3.5 Frequency (frozen)

- Bridge: first poll response (200 or 204) carrying the header, once.
- GitHub: once at load (§4). No timers, no re-checks, no polling spam.
- "Session" = one `STATE` (one paste). Re-pasting is the reset, by design.

---

## 4. GitHub check (load-time, token-free, deduped)

### 4.1 Frozen shape

- **URL (exact):**
  `https://raw.githubusercontent.com/Code-Leafy/Roblox-MCP/main/roblox/loader.lua`
  — same repo/branch the bootstrapper one-liner already uses
  (`bootstrapper.lua:11`, `START.bat:14`).
- **Trigger:** end of `bootstrap()` (`loader.lua:13054-13089`), after the
  banner prints (`:13068-13072`), after `spawnThread(pollLoop)`
  (`:13084`) and `pcall(loadPolyfills)` (`:13087`):

  ```lua
  pcall(function() spawnThread(checkGithubLoaderVersion) end)
  ```

  `checkGithubLoaderVersion` is a new local defined after
  `appendConsole` (same placement rule as §3.3). It is **not** gated on
  poll/token success — a stale raw-pasted loader (401-ing, §0) still gets
  its GitHub-newer announce, because that user needs it most.
- **Fetch — token-free, and never via `httpRequest`:**
  `httpRequest` injects `x-roblox-mcp-token` on every call
  (`loader.lua:1315-1317`). Routing the GitHub URL through it would send
  the loopback bridge token to `raw.githubusercontent.com`. **Forbidden.**
  Frozen fetch order, each step `pcall`-wrapped, first string body wins:
  1. `GAME:HttpGet(url)` — `GAME` resolved at `loader.lua:163-167`; this
     is the same mechanism the one-liner itself uses, so executors that
     bootstrapped this way can almost always do it. Errors (no
     `HttpGet`, blocked) fall through silently.
  2. Resolved executor HTTP fn (`resolveHttpFn`, `loader.lua:1295-1304`)
     called directly with
     `{ Url = url, Method = "GET", Headers = { Accept = "text/plain" } }`
     — **headers contain no token and no protocol header**; body from
     `r.Body or r.body`.
- **Parse:** §1.2 anchor pattern over the body; captured string through
  the §3.1 validator. No anchor / malformed ⇒ silent return.
- **Announce (exact text):**

  ```
  [roblox-mcp] New loader version <GH> available on GitHub (you: <LOADER_VERSION>). Update: git pull, npm run build, restart the server (START.bat), then re-paste the bootstrapper one-liner. Releases: https://github.com/Code-Leafy/Roblox-MCP/releases
  ```

### 4.2 Dedupe rule (frozen)

All three sources share the single `STATE.loaderVersionAnnounced` flag,
checked-and-set inside `announceLoaderVersion` with no yield between
check and set (Luau cooperative threading makes this race-free):

1. If `loaderVersionAnnounced` is already true ⇒ silent return.
2. GitHub additionally stands down when
   `loaderVersionBridgeVerdict == "newer"` — the bridge already told the
   user (or is telling them this poll) to re-paste; a second, differently
   worded message is spam.
3. Bridge *equal/older* verdicts do **not** suppress a GitHub-newer
   announce (different facts: local server is current, upstream is not).
4. **First writer wins** when GitHub finishes before the first poll
   response: an idle first poll may not return headers for up to
   `POLL_MS` (§0, 10 s), while `HttpGet` usually returns in well under
   that. If GitHub announces first, the later bridge check is suppressed
   by rule 1. This is accepted and safe: the GitHub message's action
   (pull + rebuild + restart + re-paste) is a superset of the bridge
   message's action (re-paste), so acting on either is correct.
   Not a bug; do not add sleeps/delays to "fix" the ordering.

### 4.3 Failure modes — all silent, all `pcall`-isolated

Offline · DNS failure · GitHub unreachable/5xx · rate-limit (raw host
serves files and does not rate-limit like the API; any error body simply
fails the anchor parse) · executor blocks external `HttpGet` ·
`GAME`/`HttpGet` absent · empty/non-string body · anchor absent ·
malformed captured version · fetch wedges forever (only the spawned
thread is occupied; poll/scan/jobs are unaffected — no timeout box is
frozen because Luau cannot cancel the wedged call anyway, cf. the
abandon-echo pattern at `loader.lua:12839-12854` which likewise only
abandons waiting).

**No log line on any failure** — not even `appendConsole` debug. One
spawned attempt per load; failure is indistinguishable from "up to date"
by design.

### 4.4 Bootstrapper: no version of its own (frozen)

`roblox/bootstrapper.lua` gets **no** `BOOTSTRAPPER_VERSION`:

- It contains no protocol or loader logic — it fetches the bridge-served
  loader (`bootstrapper.lua:39-51`) and runs it. Its behaviour is
  therefore always the bridge's current loader behaviour; a version
  number on it could only produce false "newer/older" comparisons.
- The clipboard one-liner always fetches `main`'s bootstrapper, so the
  fetcher self-updates by construction. A stale *clipboard spelling*
  (old repo/branch URL) is a docs problem (GUIDE §9 row, §6 B2), not a
  version problem.
- If the bootstrapper ever gains real logic (retries, protocol checks),
  revisit — at that point it would need its own anchor. Not now.

---

## 5. `START.bat` update check (B2)

### 5.1 Placement (frozen): after the server-start box, before STEP 1

Insert the block between the cyan `SERVER RUNNING` box
(`START.bat:17-19`) and `STEP 1 of 2` (`:21`). Justification: (a) the
server is already built and started, so the ≤5 s check delays nothing
critical — the clipboard is already copied (`:14`) before it; (b) the
notice sits in the final instruction screen that stays visible until
`pause`, right above the actions the user is about to take; (c) `ESC` is
already captured (`:15`), so the block reuses the existing colour
variables with no reordering of existing lines.

### 5.2 Check (frozen)

One `powershell -NoProfile -Command` line (batch has no multi-line PS
without a here-string file; keep it a single line like `:12`):

- Sources: local version = `package.json` `.version` at `%~dp0`
  (the same file §2.2 reads — `START.bat` uses PowerShell, already a
  hard dependency of this script at `:12`; no new deps).
- Remote: `GET https://api.github.com/repos/Code-Leafy/Roblox-MCP/releases/latest`
  via `Invoke-RestMethod -TimeoutSec 5 -Headers @{ 'User-Agent' = 'Roblox-MCP-START' }`
  (GitHub API rejects UA-less unauthenticated requests with 403).
  `releases/latest` returns the latest **stable** release only, so the
  tag is plain `vX.Y.Z`; strip the leading `v`.
- Compare **numerically** (split on `.`, `[int]` parts, major→minor→
  patch, announce only when remote **strictly greater**). String `!=`
  is forbidden: a dev checkout ahead of the latest release would
  false-announce "update available" forever. Malformed local/remote
  (non-3 numeric parts) ⇒ throw into the silent catch.
- **Failure = completely silent** (frozen choice over a dim note):
  offline users run `START.bat` at every launch; an every-time
  "couldn't check" line trains users to ignore the banner. The whole
  block is `try { ... } catch { }` with `$ErrorActionPreference`
  silenced; exit code output must be nothing.

### 5.3 Exact block (frozen text; `<remote>`/`<local>` interpolated by PS)

```bat
powershell -NoProfile -Command "$ErrorActionPreference='SilentlyContinue'; try { $local=[string]((Get-Content -Raw -LiteralPath '%~dp0package.json')|ConvertFrom-Json).version; $rel=Invoke-RestMethod -Uri 'https://api.github.com/repos/Code-Leafy/Roblox-MCP/releases/latest' -TimeoutSec 5 -Headers @{'User-Agent'='Roblox-MCP-START'}; $remote=([string]$rel.tag_name).TrimStart('v'); $lp=@($local.Split('.')|ForEach-Object{[int]$_}); $rp=@($remote.Split('.')|ForEach-Object{[int]$_}); if(($lp.Count -ne 3)-or($rp.Count -ne 3)){throw 'badver'}; $newer=$false; for($i=0;$i -lt 3;$i++){if($rp[$i]-gt $lp[$i]){$newer=$true;break};if($rp[$i]-lt $lp[$i]){break}}; if($newer){$e=[char]27; Write-Host ($e+'[1;93m  UPDATE AVAILABLE: Roblox-MCP '+$remote+' is out (you have '+$local+').'+$e+'[0m'); Write-Host '  Update: git pull, npm install, npm run build, then re-run START.bat (zip install: re-download from the releases page).'; Write-Host '  Releases: https://github.com/Code-Leafy/Roblox-MCP/releases - this window started the current version anyway.'} } catch { }"
```

Styling notes: header line uses `[1;93m` (bold yellow) — the same code
as the STEP headers (`START.bat:21`, `:29`); the cyan `[1;96m` box code
`(:17-19)` is reserved for the server-running banner so the two never
blur. Action lines are uncoloured, matching `:22-24`.

Prose rendering of the announcement:

```
  UPDATE AVAILABLE: Roblox-MCP 1.0.2 is out (you have 1.0.1).
  Update: git pull, npm install, npm run build, then re-run START.bat (zip install: re-download from the releases page).
  Releases: https://github.com/Code-Leafy/Roblox-MCP/releases - this window started the current version anyway.
```

After the block, one blank `echo.` line (matching the spacing at
`:20`/`:25`) before STEP 1.

---

## 6. Implementation checklists + test plan

Split is frozen so B1/B2 run in parallel on **disjoint files**:

- **B1** — `src/bridge.ts`, `roblox/loader.lua`, `test/*version*` (new files).
- **B2** — `START.bat`, `docs/GUIDE.md`, `README.md`.
- Neither touches `src/server.ts`, `BRIDGE_PROTOCOL_VERSION`, or
  `PROTOCOL_VERSION`. All announce strings above are verbatim contract;
  B2 docs quote them, so B2 does not depend on B1 having landed.

### 6.1 B1 checklist — bridge (`src/bridge.ts` only)

1. Add `LOADER_VERSION_HEADER` / `SERVER_VERSION_HEADER` exports next to
   `PROTOCOL_HEADER` (`:218`); add `LOADER_VERSION_ANCHOR_RE` (§1.2 regex)
   and exported `parseLoaderVersion(text)`.
2. Append `"loader-version-announce"` to `BRIDGE_FEATURES` (`:226`); add
   one bullet to the `"14"` `PROTOCOL_CHANGELOG` entry (`:237`) describing
   the two headers; grep tests for exact features/changelog-count pins
   (`14:6changes` etc.) and update in the same commit.
3. Add cached fields + lazy readers: `readLoaderVersion()` (via
   `loaderPath()`, parse anchor) and `readServerVersion()` (candidate
   `package.json` paths per §2.2, semver-ish validation regex). Cache is
   `undefined` = uncomputed, then frozen (including frozen `null`).
4. `protocolHeaders()` (`:1896`): conditionally spread
   `X-Roblox-Mcp-Loader-Version` / `X-Roblox-Mcp-Server-Version` when the
   cached values are non-null. This one edit covers `/loader.lua`,
   `/poll` 200+204, `/log`, `/capabilities`.
5. `GET /loader.lua` handler (`:2149`): parse the served text with
   `parseLoaderVersion`, store into the cache (served value wins), and
   ensure the response carries the header even if the cache was
   previously `null`.
6. Do **not** add a `/version` route; do **not** bump
   `BRIDGE_PROTOCOL_VERSION`; do **not** add version fields to any JSON
   body (poll-200 body is a job).

### 6.2 B1 checklist — loader (`roblox/loader.lua` only)

1. Add anchor line + `LOADER_VERSION` above `PROTOCOL_VERSION` (§1.1/1.2),
   value `"1.0.1"`; add `STATE.loaderVersion` assignment (§1.3) and the
   two `STATE` fields (§3.2). Leave `STATE.version` and
   `PROTOCOL_VERSION = "14"` untouched.
2. Add `compareLoaderVersions` after `parseProtocolInt` (§3.1 steps
   exactly, incl. 6-digit cap and suffix-ignored rule).
3. Add `announceLoaderVersion` + `checkGithubLoaderVersion` after
   `installConsoleOverrides` (§3.3/§4.1 placement rule). GitHub fetch
   must not call `httpRequest` (token leak, §4.1) — fetch sites are
   `GAME:HttpGet` then token-free resolved-fn request only.
4. Add the bridge-check sibling block in `pollLoop` (§3.4), after the
   protocol block; protocol announce/self-update code unchanged.
5. Add the spawn at the end of `bootstrap()` (§4.1). Nothing else in
   `bootstrap()` moves; banner/scan/polyfills order preserved.
6. Grep-verify: exactly one `local LOADER_VERSION =` assignment in the
   file; the strings `httpRequest("GET", BRIDGE_BASE .. "/loader.lua"`
   (self-update) and protocol warn text unchanged.

### 6.3 B1 tests (new files; house style = `node:test`, no network, no client)

`test/bridge-loader-version.test.ts` (runs against `dist/bridge.js`,
fixture style of `test/bridge-round2.test.ts`):

1. `parseLoaderVersion` units: valid anchor ⇒ value; prerelease/build
   suffix preserved; prose-mention decoy (`LOADER_VERSION` in a comment
   without the trailing anchor) ⇒ `null`; anchor with malformed value
   (`"1.0"`, `"x.y.z"`, unterminated quote) ⇒ `null`; duplicate anchors
   ⇒ first match.
2. `GET /loader.lua` response carries `x-roblox-mcp-loader-version`
   equal to the anchor value extracted from the on-disk
   `roblox/loader.lua` by the test's own regex copy, and
   `x-roblox-mcp-server-version` equal to `package.json`'s version read
   by the test from repo root.
3. Poll fixtures: 204 (idle) and 200 (queued job) responses both carry
   both headers; body of the 200 poll is still exactly the job object
   (no version fields leaked into the payload).
4. `BRIDGE_PROTOCOL_VERSION` still `"14"` (pin alongside existing
   `test/bridge-wait-client.test.ts:90`).

`test/loader-version-static.test.ts` (source pins, style of
`test/loader-selfupdate-static.test.ts`):

1. Exactly one `local LOADER_VERSION = "…"` assignment; its value equals
   `package.json` version parsed by the test (the §1.3 tripwire); the
   line carries the `-- ROBLOX_MCP_LOADER_VERSION` anchor; the constant
   is declared **before** `STATE.loaderVersion = LOADER_VERSION` and
   before `pollLoop`.
2. Compare: static pins for the §3.1 step literals (anchored core
   pattern `^(%d+)%.(%d+)%.(%d+)$`, 6-digit guard, suffix charsets,
   `tonumber` numeric compares, no reuse of `parseProtocolInt` for
   semver) **plus** a TS mirror implementation in the test run against
   the full §3.1 vector table. Honest limitation, stated in the test
   file header: the mirror pins the *spec*; the Luau code is pinned
   statically (house style — the suite has no Luau interpreter), so
   live-client execution of the compare remains unverified by `npm test`
   (per repo `AGENTS.md`, that was never what `npm test` proves).
3. Announce-once pins: `STATE.loaderVersionAnnounced` set before
   `pcall(_origPrint` inside `announceLoaderVersion`; bridge block
   guarded on `loaderVersionBridgeVerdict == nil`; GitHub function
   checks `loaderVersionAnnounced` and `~= "newer"` verdict before
   announcing; no getgenv persistence for the announced flag.
4. Security pin: the GitHub-check section contains the raw GitHub URL
   and `GAME:HttpGet` (or the token-free request shape) and does **not**
   contain `httpRequest(` — regression pin against the token-leak shape.
5. Prior surfaces intact: protocol warn text, self-update gate
   (`bridgeNewer`), banner prints in `bootstrap()`, and
   `spawnThread(checkGithubLoaderVersion)` occurring after
   `spawnThread(pollLoop)` — pins in the style of
   `loader-selfupdate-static.test.ts:128-137`.

### 6.4 B2 checklist — `START.bat` + docs

1. Insert the §5.3 block verbatim between `START.bat:19` (server box)
   and `:20` (`echo.` before STEP 1); add the trailing blank `echo.`.
   No other lines move. (If a static test pins `START.bat` contents,
   update it in the same commit — grep `test/` for `START.bat`.)
2. Verify in Temp (not in-repo): copy the PS block into a scratch `.ps1`
   with `$local`/`$remote` stubbed and assert output for three vectors —
   remote ahead ⇒ 3 lines printed; equal ⇒ silent; local ahead
   (dev checkout) ⇒ silent. Then run the real one-liner once: exit code
   0 regardless of network (online ⇒ maybe the banner; offline ⇒
   silence). Delete scratch files; nothing in the repo retains them.
3. `docs/GUIDE.md` §8 (Stop and update, `:127-135`): append one sentence
   — *"`START.bat` checks the latest GitHub release on each run and
   prints an update banner (silently, if offline); the executor loader
   likewise announces once per session when a newer loader is available
   — re-pasting the bootstrapper one-liner is always safe."*
4. `docs/GUIDE.md` §9 (Troubleshooting table, `:139-147`): add three rows:
   - `“New loader version available” in the executor` → *Advisory only —
     your session keeps working. Re-paste the bootstrapper one-liner
     (or rerun START.bat to re-copy it), or restart the server if it
     says the server is the stale side.*
   - `UPDATE AVAILABLE banner from START.bat` → *A newer release is on
     GitHub: `git pull`, `npm install`, `npm run build`, re-run
     START.bat (zip installs: re-download from Releases). The window
     still started the current version.*
   - `No version announcement at all` → *Expected with an older
     bridge/loader (headers absent) or offline. Version announcements
     never block the session; check manually in §8.*
5. `README.md`: one sentence at the releases note (`:438`,
   "Releases are cut from `vX.Y.Z` tags…"): *"`START.bat` and the executor
   loader each announce a newer release once — silently when offline or
   already current."*

### 6.5 Failure-mode table (frozen expectations)

| Scenario | Bridge header | Loader behaviour | `START.bat` |
| --- | --- | --- | --- |
| Old loader + new server (server updated/restarted, stale chunk running) | Newer loader version on first poll | **Announce** "re-paste bootstrapper / rerun START.bat"; session keeps working | Banner only if behind latest release |
| New loader + old server (fresh paste, server process not restarted; incl. files updated on disk) | Older (cached) loader version | **Announce** "restart server (STOP.bat → START.bat)"; protocol unchanged | Silent (server already started old code; check compares versions, not processes) |
| Equal versions | Equal | Silent (verdict recorded; GitHub may still announce if upstream newer) | Silent |
| Old loader + old server, newer release on GitHub | Equal (both old) or absent | **Announce via GitHub check** with pull/rebuild/restart/re-paste text | **Announce** `UPDATE AVAILABLE` banner |
| No header (pre-feature bridge) | Absent | Bridge check skipped silently; GitHub check still runs | Unaffected (independent check) |
| Offline (loader) | n/a (loopback unaffected) | GitHub fetch fails in `pcall` ⇒ silent; bridge announce still works | Silent (catch-all) |
| GitHub unreachable / 5xx / rate-limited API | n/a | Silent (anchor parse fails or fetch errors) | Silent (`Invoke-RestMethod` throws ⇒ catch) |
| Executor blocks external `HttpGet`/`request` | n/a | Fallback path also fails ⇒ silent; bridge announce unaffected | Unaffected |
| Bootstrapper path (normal one-liner) | Always current served loader ⇒ equal, unless server restarted mid-session | Silent normally; stale running chunk is the bridge-newer row above | Clipboard one-liner unchanged |
| Stale raw local file pasted directly | Poll 401s (no token) — bridge verdict may never register | **GitHub check announces** (not gated on poll); existing 401 hint still fires once | Unaffected |
| Malformed/foreign header value | Garbage string | `compareLoaderVersions` ⇒ `nil` ⇒ silent, verdict unset | n/a |
| Protocol mismatch **and** version mismatch same poll | Both headers differ | Protocol warn-once **and** version announce-once both fire (separate flags, protocol first) | n/a |
| Dev checkout ahead of latest release | n/a | GitHub main may be ≥ running ⇒ silent when not behind | Silent (numeric `>` only, §5.2) |

### 6.6 Acceptance (both beads)

`npm run typecheck` and `npm test` green (new tests included; any
features/changelog pin updates in the same commit as the §6.1 step 2
change); `START.bat` Temp verification (§6.4 step 2) recorded in the B2
PR/commit body with actual outputs; **not** claimed: any live-client
behaviour — announce text appearing in a real executor console is a
separate verification run against a live client, out of scope here.

---

## Bugs found

- **`src/server.ts:115` hardcodes the server version** (`"1.0.1"`),
  duplicating `package.json:3`. Drift already possible today; §2.2 routes
  around it for the new header but does not fix it (out of B1 scope).
- **`STATE.version = "1.0.0"` (`loader.lua:380`) is stale and unread.**
  Two version-shaped constants in one file, neither equal to
  `package.json`. §1.3 adds a third, correct one and leaves this for a
  cleanup (wish below) rather than breaking unknown pins silently.
- **Token-leak shape in the existing helper:** `httpRequest`
  (`loader.lua:1306-1356`) unconditionally injects the bridge token.
  Any future "just reuse `httpRequest` for an external URL" change leaks
  the loopback token off-machine. §4.1 forbids the reuse and §6.3 test 4
  pins it, but the helper itself remains a loaded footgun.
- **Stale test title:** `test/bridge-round2.test.ts:76` names a test
  `BRIDGE_PROTOCOL_VERSION is the string "3"` while asserting `"14"`.
  Pre-existing rot, adjacent to §6.1 step 2's pin updates.

## Did not work well

- `hivemind_find` returned zero results for loader-version/protocol
  queries — no prior learnings to reuse; the design is built entirely
  from current source. (Call was made once, as required.)
- The suite has **no Luau interpreter**, so the §3.1 compare can only be
  spec-mirrored + statically pinned (§6.3). The actual Luau pattern
  behaviour (e.g. greedy captures in step 3/4 stripping) is unverified
  until someone runs it in an executor — explicitly out of scope for
  this offline design cell, and flagged rather than papered over.
- `START.bat` + PowerShell nested quoting (`"…'$var'…"` inside a batch
  double-quoted argument, `%~dp0` expansion) is fragile to edit by eye;
  §5.3's one-liner is long precisely because of it. The Temp execution
  check in §6.4 step 2 is mandatory, not optional garnish.
- First-poll header latency (up to `POLL_MS` 10 s, `bridge.ts:549`)
  makes announce ordering between bridge and GitHub checks
  nondeterministic; §4.2 rule 4 accepts this instead of adding delay
  machinery, but it is a real (if harmless) wart.

## Wishes

- One shared runtime version reader: `package.json` version read once in
  `src/` and reused by `bridge.ts` headers **and** `server.ts:115`
  `McpServer` version, deleting the hardcode.
- Delete `STATE.version` (`loader.lua:380`) once pins are audited, or
  alias it to `LOADER_VERSION` in one line after `:1189`.
- Loader sends its own `X-Roblox-Mcp-Loader-Version` outbound (one line
  next to `loader.lua:1321`) so `executor_status` can show
  running-vs-served versions without a poll — cheap, but scope creep for
  B1; deliberate non-goal here.
- A `GET /version` JSON endpoint **later**, only if humans (not the
  loader) turn out to need a body-shaped version probe; headers already
  cover the loader's need.
- A Luau interpreter (or a minimal pattern-semantics harness) in the
  test suite so loader pure functions like `compareLoaderVersions` can
  be executed, not mirrored.
