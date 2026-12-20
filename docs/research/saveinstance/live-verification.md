# saveinstance built-in serializer — live verification (Blade Ball)

- **Cell:** `roblox-mcp-8bybl8-mxvmubj43tj` · **Epic:** `roblox-mcp-8bybl8-mxvmubgi2fc` · **Coordinator:** RedMountain
- **Branch verified:** `swarm/saveinstance-strongest` (`git branch --show-current`); pre-existing untracked
  `docs/marketing/`, `docs/research/blade-ball/`, `docs/research/bugfix/` untouched. No tracked code edits.
- **Method:** ROBLOX MCP only (`tools.roblox.*` via execute). Read-only except one loader reload + one export.
  No `remote_fire`/input/teleport. Gates read first: `serializer-design.md` §1 (format), §5 (streaming/caps), §11 (open gates).
- **Date basis:** host timestamps 2026-12-20T09:28–09:50Z (bridge clocks); durations below are measured tool wall times.
- **Overall verdict: FAIL** — the built-in serializer enumerates the place correctly but aborts on its first
  serialize slice with `io/prop_count_mismatch`; no artifact is produced, so format/Studio validity cannot be shown.

## Setup evidence

| Step | Call | Result |
|---|---|---|
| Status | `executor_status` | `Frost#2298` (Frost 3.8.4, protocol `"14"`) connected/attached, scan cached 09:28:00Z; present incl. `saveinstance`, `writefile`, `appendfile`, `readfile`, `isfile`, `listfiles`, `crypt.hash`, `decompile`, `getscriptbytecode`, `loadstring`. Status `game` was `null`. 27 ms. |
| Place confirm (in-client) | `executor_execute` → `game.PlaceId` | `13772394625` (Blade Ball), JobId `4bfe93f4-9ad5-4451-8778-223d8797d056`, 61 ms (in-client 53 ms). |
| Loader reload | `executor_execute`: `loadstring(game:HttpGet("http://127.0.0.1:8787/loader.lua"))` pattern, fallback to executor `request` | **`game:HttpGet` worked** (request fallback not needed): source 474,548 bytes, `pcall(fn)` returned a table, 173 ms (in-client 166 ms). |
| Re-attach/scan | `executor_status` + `executor_capabilities` | New loader registers as **`Frost#3308`** (same PlaceId/JobId verified in-client, 214 ms execute). Fresh scan 09:50:30Z on `#3308` present list incl. `writefile/appendfile/readfile/crypt.hash/decompile/saveinstance`. **Caveat:** a scan dispatched to old `#2298` timed out after 30,000 ms (old loader still connected/heartbeating briefly after takeover — see Bugs). All later calls targeted `Frost#3308` explicitly. |

## The single export (run once, not retried)

Running-host schema (via search) is still the pre-PR shape `saveinstance_export({options, confirm, timeoutMs, client})`,
while on-disk `src/tools.ts` already implements the new §9.1 top-level args. Design args were therefore nested in
`options` (the only channel the running host exposes); whether the running host validates/forwards them opaquely is
recorded from the result itself.

```json
{"confirm":true,"timeoutMs":600000,"client":"Frost#3308",
 "options":{"root":"game","format":"binary","engine":"auto","maxInstances":200000,
   "maxBytes":268435456,"timeBudgetMs":600000,
   "scripts":{"mode":"decompile-or-placeholder","saveBytecodeIfNoDecompile":false,"perScriptTimeoutMs":3000}}}
```

**Verbatim result (unwrapped from MCP trusted-value envelopes), 2,419 ms wall, `timeoutHit:false`:**

```json
{"ok":false,"code":"io","reason":"prop_count_mismatch","engine":"auto",
 "exportId":"si-4398890-434411",
 "attempts":[{"engine":"builtin","outcome":"failed","detail":"prop_count_mismatch"}],
 "partial":{"artifactPath":".roblox-mcp/exports/si-4398890-434411.rbxl.partial","bytesWritten":0},
 "progress":{"phase":"serialize","instancesDone":1,"instancesTotal":156811,"bytesWritten":1009,"elapsedMs":2167},
 "histogram":{"total":156811,"counted":156811,"capped":false,"byClass":{…}}}
```

Histogram highlights (full map returned): `ModuleScript 44879, UIStroke 12134, TextLabel 11657, ImageLabel 9764,
Frame 9152, ParticleEmitter 6479, UICorner 5354, Folder 4723, Attachment 4545, UIGradient 4261, ImageButton 4129,
Animation 3779, Part 2883, MeshPart 2069, LocalScript 2015, Script 59, DataModel 1, "": 5` (plus ~180 more classes).

### Artifact verification (in-client, bounded snippets)

- `isfile(".roblox-mcp/exports/si-4398890-434411.rbxl.partial")` → **false**; `readfile` → `File does not exist`.
- `listfiles(".roblox-mcp/exports")` → **empty** (dir exists, created in executor FS root; root listing 263 entries).
  Alternate guesses (`workspace/…`, `.roblox-mcp/<file>`) also absent. 220 ms / 208 ms.
- Consequently there is **no file to size, hash, or hex-dump**: no SHA-256, no first-64-bytes, no `<roblox!` magic and
  no `END` chunk could be inspected. `progress.bytesWritten=1009` evidently never reached the FS (buffered sink
  aborted by the PROP-count assert before flush), while `partial.bytesWritten=0` — the reported `artifactPath`
  points at a file that does not exist.
- `saveinstance_retrieve` (once, legacy running-host args `{nameHint:"si-4398890-434411", placeId:13772394625}`):
  `ok:false, code:"not_found"`, `found:[]`, 24 Frost/Solara candidate dirs searched, nothing stored, 9 ms.
  Binary-corruption assessment is therefore **unverified, not failed**: there was nothing to copy, and the old
  retrieve schema has no `exportId`/`sourcePath` arg (design §6 R4) to correlate by.

## Per-criterion verdicts (design §1/§5/§11 gates)

| Criterion | Verdict | Evidence |
|---|---|---|
| Format validity (`<roblox!` header, chunks, `END`) | **FAIL / UNVERIFIED** | Export aborted pre-flush; no artifact exists in-client to parse. Header/INST/PROP/PRNT/`END` and Studio-open (F1–F8, §1.3) all unproven live. |
| Instance counts vs map report | **PASS (enumeration)** | Serializer pass-1 `histogram.total = counted = 156,811`, `capped:false`. Earlier map report said ~156,017 descendants (capped partial histogram). Both stated honestly: serializer counts 794 more (+0.5%) — consistent within live-tree drift/root inclusion; no cap truncation. Written count 0 (aborted at `instancesDone=1`). |
| Script honesty (captured vs placeholder) | **UNVERIFIED** | Aborted in `serialize` phase before any `scripts` counts were returned; `decompile` is scan-proven but no decompile/placeholder/server-only counts exist in the failure result to audit. No artifact to grep for §4 placeholders. |
| Streaming completion (FS slices, `.partial`, `END`) | **FAIL** | Sink never flushed a first slice: exports dir empty, `isfile=false`. Streaming/yield machinery ran (progress emitted) but completion semantics failed at the §1.1 PROP-count assert. |
| Progress events (§5.4) | **PASS (snapshot) / cadence UNVERIFIED** | Failure result carries `progress{phase:serialize, instancesDone:1, instancesTotal:156811, bytesWritten:1009, elapsedMs:2167}` — host surfaced the latest `/log` snapshot as designed. Only the final snapshot is visible through the tool result; throttle/cadence (§5.4) cannot be confirmed from MCP alone. |
| Fallback behavior (§3/§9.4) | **PASS (negative case)** | `io/prop_count_mismatch` is not `serializer_unavailable`, so `engine:"auto"` correctly did **not** fall through to executor `saveinstance()`: `attempts` contains only the failed builtin attempt. No executor file was produced as a silent substitute. |
| Caps (§5.5) | **UNVERIFIED (not exercised)** | 156,811 < `maxInstances` 200,000 ⇒ no `too_large`; 2.4 s ≪ `timeBudgetMs`; `timeoutMs:600000` passed through, `timeoutHit:false`. No cap was hit, so cap enforcement (incl. `maxBytes`) is unproven live. |

## Commands, durations, sizes/hashes

| # | Command (ROBLOX MCP) | Duration | Size/hash |
|---|---|---|---|
| 1 | `executor_status` | 27 ms | — |
| 2 | `executor_execute` place check (`Frost#2298`) | 61 ms | PlaceId 13772394625 |
| 3 | `executor_execute` loader reload via `game:HttpGet` | 173 ms | loader source 474,548 B |
| 4 | `executor_capabilities` → `Frost#2298` (old loader) | 30,000 ms timeout | job `763fba30…` timed out |
| 5 | `executor_capabilities` → `Frost#3308` + place re-check | 466 ms total | scan 09:50:30Z |
| 6 | `saveinstance_export` (ONCE, binary, confirm) | 2,419 ms | exportId `si-4398890-434411`; 156,811 enumerated; **no artifact, no size, no SHA-256** |
| 7 | `executor_execute` artifact check (`isfile/readfile/listfiles/crypt.hash`) | 220 ms | `isfile=false`, exports dir empty; hash never computed (no bytes) |
| 8 | `executor_execute` FS listing scan | 208 ms | root 263 entries; matches only `.roblox-mcp`, `.roblox-mcp\exports` |
| 9 | `saveinstance_retrieve` (once) | 9 ms | `not_found`, 24 dirs searched, nothing stored |

Not verified (explicitly): Studio round-trip / F7 MIT cross-read, SSTR zero-vs-MD5 hash (gate §11.1),
XML mode, job-chunk transport, per-script decompile outcomes, cap enforcement, binary-safe retrieve
(running host predates the §6 fix and no file existed). No second export was attempted, per instructions.

## Bugs found

Filed back to coordinator (RedMountain) — no tracked code edited by this cell.

1. **`prop_count_mismatch` on a real place (serializer bug, §1.1 invariant).** The built-in writer aborts at the
   first serialize slice (`instancesDone=1` of 156,811) because a PROP column count ≠ its INST count. This is the
   designed assert firing on a real bug — Blade Ball cannot be exported by v1 as-is. Missing localization: the
   failure carries only `detail:"prop_count_mismatch"` — no class, property, expected/actual counts.
2. **Phantom partial artifact.** Result reports `partial.artifactPath` + `progress.bytesWritten=1009`, yet the file
   does not exist in the executor FS (`isfile=false`, dir empty) and `partial.bytesWritten=0`. Buffered-but-unflushed
   bytes are reported as if an artifact path exists; retrieve/host correlation against that path would chase a ghost.
3. **Loader takeover dual-client ambiguity.** Reloading creates new client `Frost#3308` while old `Frost#2298`
   remains connected; a scan targeted at the old key timed out after 30 s instead of failing fast / re-routing to the
   live loader in the same JobId. Worked around by targeting `#3308` explicitly.
4. **Running-host schema is pre-PR.** The session MCP host still exposes the old `options`-passthrough
   `saveinstance_export` and a `saveinstance_retrieve` without `exportId`/`sourcePath`, while on-disk `src/tools.ts`
   implements §9.1 top-level args. Live verification had to nest design args in `options`; §6 R4 correlation and R1–R3
   binary-safe retrieve remain untested until the host restarts on the new dist.
5. **Failure `engine` echoes the request (`"auto"`)** rather than the attempted engine; minor, but consumers must
   read `attempts[]` for ground truth.

## Did not work well

- One-export constraint + thin failure detail means the mismatching class/property cannot be localized from this run;
  a re-run after a fix needs a fresh cell.
- Progress is only visible as the final snapshot inside the failure result — no way via MCP to audit cadence or count
  `/log` progress messages during the run.
- Host `executor_status.game` was `null` for the new client even after in-client PlaceId proof; place identity had
  to be established by raw `executor_execute`.

## Wishes

- Failure results carry `mismatch:{className, property, expected, actual}` for `prop_count_mismatch`.
- `partial` is reported only when the file actually exists on the executor FS (existence-checked, flushed-bytes count).
- Loader takeover deregisters/supersedes the old clientKey for the same JobId (or host routes by JobId recency), so
  stale-loader jobs fail fast instead of timing out.
- Restart the session MCP host on the new dist, then re-run this verification (fresh cell, one export): confirm
  `<roblox!` header + `END`, in-client SHA-256 vs retrieve stored-bytes SHA-256 equality, script counts, and a
  Studio/F7 cross-read of the artifact.
