# Bytecode live verification — B3 (one full Blade Ball export, B1 fixes + embed attempt)

- **Cell:** `roblox-mcp-8bybl8-mxvujgd8hpg` · **Epic:** `roblox-mcp-8bybl8-mxvujgav1ab` · **Coordinator:** RedMountain
- **Branch:** `feat/saveinstance-serializer` (B1+B2 changes uncommitted in tree; **no code edits, no commit** by this cell — this report + Temp scratch only).
- **Label: LIVE-PARTIAL.** One serialized live export completed and was walker-verified, but the
  bytecode-embed live path was **not exercised** (see the dispatch-spec contradiction below), the
  job result envelope was lost to the expected shim timeout, and `saveinstance_bytecode_extract`
  is unavailable on the running server (pre-B2 catalog). No rates below are fabricated: every
  number is from the host-side Temp walker over the artifact this run left behind, cross-checked
  against the loader's own progress/saved console lines.

## Headline

B1's capture fixes work live at place scale: plain placeholders collapsed **36.37% → 2.48%**
(16,660 → 1,136 of ~45.8k script sources), the 15,469-instance 100%-placeholder window is gone
(longest plain run 234, zero full 1%-buckets), and the split reasons now show exactly where the
remaining failures sit — 1,122 of 1,136 are `decompile_timeout_orphan_gate` tail episodes.
Bytecode coverage of failures is **0%**, not because B1's embed code failed, but because it was
never armed: the dispatch spec (`saveBytecodeIfNoDecompile:false` + "embed option ON per B1 key")
is unsatisfiable against the shipped B1 tree, which has no separate embed key (grep-confirmed,
§Bugs). One follow-up dispatch with `saveBytecodeIfNoDecompile:true` is required to exercise
embed + live extraction. Wall time 396 s; size 128,477,120 B (+22.3% vs baseline — more real
source, §Size).

## Preconditions (checked before dispatch)

| # | Check | Result |
|---|---|---|
| 1 | `npm run typecheck` | exit 0 (`tsc --noEmit`, clean) |
| 2 | Targeted tests `saveinstance-loader` + `saveinstance-tools` + `tool-count-drift` (node --experimental-strip-types --test) | **71 pass / 0 fail** (3.2 s). Includes "export: B1 fidelity counters survive host handler verbatim", "bytecode extract: … round-trips", drift guard 140/77/63, protocol 14 |
| 3 | `bridge_attach` + `executor_status` | Frost#3750 attached, protocol 14, 1 client; scan present: `decompile`, `getscriptbytecode`, `getscripthash`, `crypt.hash`, `crypt.base64encode`, `base64encode`, `saveinstance` (all function) |
| 4 | Place = Blade Ball | `game.PlaceId=13772394625`, `game.GameId=4777817887` via executor_execute (status `game` field was null); 13772394625 is the Blade Ball place per `docs/research/blade-ball/*` |

## B1 embed key — found in tree (the contradiction)

Task spec for this run: `scripts {mode:"decompile-or-placeholder", perScriptTimeoutMs:3000,
saveBytecodeIfNoDecompile:false, embed option ON per B1 key}`.

What B1 actually shipped (verified by grep/read in this tree):

- `roblox/loader.lua:11361` — `ctx.saveBytecode = scriptsOpt.saveBytecodeIfNoDecompile == true`
  is the **only** embed gate. `siEmbedBcPlaceholder` (`:9077ff`) returns nil immediately when
  `ctx.saveBytecode` is false; `ctx.bytecodeMode` (`:11434`) is the separate raw path
  (decompiler-absent only).
- `src/tools.ts:4484` — `SI_SCRIPTS_ARG_KEYS = {"mode","saveBytecodeIfNoDecompile","perScriptTimeoutMs"}`:
  no embed key exists host-side either; the B1 host test pins this ("no option added",
  `test/saveinstance-tools.test.ts`).
- Repo-wide grep for `embedBytecode|bytecodeEmbed`: **0 hits** outside `dist/`.

So "embed ON" ≡ `saveBytecodeIfNoDecompile:true` in the shipped tree, directly contradicting
the spec's `false`. I dispatched the spec's literal `false` plus an (ignored) `embedBytecode:true`
inside `scripts` rather than re-dispatching mid-run — the single-run rule forbids a second
dispatch while the detached first job is still writing, and cancelling would not stop the Luau
thread anyway (abandon-only semantics). RedMountain was mailed this finding (msg 1289) before
polling completed. Consequence is confined to the embed rows of the verdict table: B1's
drain/negative/ladder/rescale behaviour is fully exercised by this run; the embed branch
(`siEmbedBcPlaceholder`, `roblox-mcp-bc-b64/v1` emission) is **UNEXERCISED live**.

## Sequence (verbatim evidence)

| # | Step | Result |
|---|---|---|
| 1 | swarm init / hivemind_find / reserve | DarkForest; no prior learnings; report path reserved |
| 2 | Typecheck + targeted tests | exit 0; 71/71 pass |
| 3 | bridge_attach + executor_status | Frost#3750 attached, protocol 14 |
| 4 | Place check | PlaceId 13772394625 (Blade Ball) |
| 5 | Loader reload `game:HttpGet('http://127.0.0.1:8787/loader.lua')` + loadstring/pcall | ok, source **560,814 B**, result table, 100 ms; new client key **Frost#4269** (old #3750 superseded) |
| 6 | **ONE** `saveinstance_export` dispatch | `confirm:true, timeoutMs:3660000, client:"Frost#4269"`, options nested (running-host wrapper schema): `{root:"game", format:"binary", engine:"auto", maxInstances:200000, maxBytes:268435456, scripts:{mode:"decompile-or-placeholder", perScriptTimeoutMs:3000, saveBytecodeIfNoDecompile:false, embedBytecode:true}}` — **`timeBudgetMs` omitted** (auto-sentinel rescale per A3 §1.8). Dispatch epoch 1797772632922 (13:17:12.9Z) |
| 7 | Export call result | **Shim timeout** (`MCP error -32001: Request timed out`) at ~60 s — expected; loader continued detached. **Not re-dispatched.** |
| 8 | Polling (exports dir + console_read + status) | exportId **`si-16788298-392927`**; progress to `ModuleScript.ScriptGuid` 95,116/152,810 @ elapsed 16.8 s (13:17:29Z); long Source-column capture (~270 s, file size frozen at 33,667,674 B while buffered); `ModuleScript.Source` done: scriptsDone=50,689 @ elapsed 287.0 s (13:22:00Z); then flush to final size |
| 9 | Completion | `phase:"done"`, elapsedMs **396,048**, instancesDone 152,810/152,810; console seq 4: `[roblox-mcp] saveinstance saved: .roblox-mcp/exports/si-16788298-392927.rbxl (128477120 bytes, 152810 instances)` at 13:23:49Z; pendingJobs 1 → 0. **Wall dispatch→saved ≈ 396 s** |
| 10 | Job result envelope counters | **UNVERIFIED — lost** (shim timeout; progress/console lines carry no `ctx.scripts` counters). Walker-inferred proxies reported instead, labelled as such |

## Artifact (host-side, read-only walker)

Own Temp Node walker (`si-walk-live.mjs`, no deps; spec-fact parser written for this cell —
header → INST referent delta-decode → PROP `0x01` Source columns per script class → PRNT count;
dual-mode LZ4 branch included but unused: 0 compressed chunks). **Walker self-validation:** run
over the A1 baseline file it reproduces A1 exactly (45,819 sources; 16,653 `decompile_timeout`
+ 7 `decompile_failed`; 19,873 distinct real hashes; longest run 15,469; 36 full buckets), so
the new-file numbers below use a cross-validated parser.

- **Path:** `%LOCALAPPDATA%\Frost\data\Workspace\.roblox-mcp\exports\si-16788298-392927.rbxl`
- **Size:** 128,477,120 B · **SHA-256:** `7d94d56a971412697dba336e6ba309d82a9c2c9b5f2ae1b9679e742086309bf5`
- **Header:** `<roblox!` magic ✓, 310 classes / 152,810 instances (baseline: 312 / 150,392 — place drift)
- **Framing:** exact-EOF ✓ — 1 SSTR / 310 INST / 3,653 PROP / 1 PRNT (152,810 pairs) / 1 END (`</roblox>` payload), 0 compressed chunks, walk ends exactly at EOF (128,477,120), no framing error. Studio-shape framing claim is limited to this structural check; a Studio open was **not** performed by this cell (coordinator-owned, A3 §4.4).

### Sources by class

| Class | Sources | Real | Distinct real | Placeholders (all plain) |
|---|---:|---:|---:|---:|
| ModuleScript | 44,801 | 43,665 (97.46%) | 26,643 | 1,136 |
| LocalScript | 895 | 895 (100%) | 157 | 0 |
| Script | 65 | 65 (100%) | 30 | 0 |
| **Total** | **45,761** | **44,625 (97.52%)** | **26,829** | **1,136** |

(Per-class distinct sum = 26,830; one hash is shared across classes, global distinct = 26,829.
Baseline global distinct was 19,873 — this run recovered ~6,956 more distinct real sources.)

### Placeholder reasons (new split reasons, walker-measured)

| Reason | Instances | Share of placeholders |
|---|---:|---:|
| `decompile_timeout_orphan_gate` | 1,122 | 98.77% |
| `decompile_failed` | 12 | 1.06% |
| `decompile_timeout_race` | 2 | 0.18% |
| `decompile_timeout_alloc_exceeded` | 0 | — |
| `decompile_timeout_budget_exhausted` | 0 | — |
| `server_only` | 0 | — |

Plain placeholders (no bytecode block): **1,136**. Bytecode-carrying placeholders: **0**
(embed never armed — every embedded-block decode-verify the walker performs therefore had
nothing to verify; md5/len/canonical-b64 checking code path exercised only against the
baseline file's zero blocks and offline fixtures in the targeted tests, not live).

## Verdict table — every A3 §4.4 B3 target

| # | Target (A3 §4.4) | Verdict | Number |
|---|---|---|---|
| 1 | Plain placeholders **<1%** of script instances | **FAIL** (rate goal) | **2.48%** (1,136 / 45,761) vs baseline 36.37% (16,660 / 45,819) — 14.7× better, still 2.5× over target. Term decomposition (walker): orphan-gate tail 1,122 + genuinely-failed 12 + race-exhausted 2; budget terms 0 |
| 2 | Bytecode coverage of failures **100%** (`decompile_timeout_*` + `decompile_failed` carry verified embedded bytecode) | **FAIL** | **0 / 1,136 (0%)** — embed path inert under this dispatch (spec/key contradiction, §Bugs). This is a dispatch failure, not evidence against B1's embed code, which was never armed live |
| 3 | Window check: no 1%-column bucket at 100% plain-placeholder | **PASS** (with near-miss caveat) | **0 / 100 full buckets** (ModuleScript column; baseline 36). Longest consecutive plain run **234** (tail, indexes 44,404–44,637 of 44,801) vs baseline 15,469. Caveat: worst bucket is 99.43% plain (last bucket) — the tail orphan-gate episode nearly re-creates a full bucket at column end |
| 4 | Wall time reported vs §2.3 formula; completes within effective budget (3,600 s hard cap) | **PASS** (completion) / effective-budget value UNVERIFIED | Loader elapsed **396,048 ms**; observed wall dispatch→saved ≈ 396 s. `capsEffective` lost with envelope, so rescaled-budget value is unverified — but completion in 396 s with `timeBudgetMs` omitted is consistent with auto-sentinel rescale having lifted the 600 s floor's per-unique starvation (baseline regime: 200 ms floor for essentially every attempt). No budget-exhaustion placeholders emitted |
| 5 | Size: uncompressed reported vs 105,032,274 B; LZ4-retrieved ≤ ~16% incl. embedded slice | **Reported** / LZ4 **UNVERIFIED** | Uncompressed **128,477,120 B (+23,444,846 B, +22.3%)** — growth is real source text (ModuleScript real bytes 88,591,871 B vs baseline 64,765,481 B per-instance sum; +6,956 distinct sources), not embed (0 embedded bytes). No retrieve/LZ4 was run in this cell's dispatch list, so the LZ4 row is unverified |
| 6 | Counter sanity: `attempted ≈ U` (27k–36.5k), `orphanSkipped` small vs 16,653, `drainWaitMsTotal ≤ 120,000`, histogram present, `negativeHits ≈ failed-clone instances` | **UNVERIFIED (envelope lost)**; walker proxies favourable | `attempted`/histogram/drain/negative counters were in the lost job envelope. Proxies: distinct real 26,829 + failed uniques ⇒ attempted plausibly ≈27.6k+ (in A3's range, low end); orphan-gate placeholder instances 1,122 (vs 16,653 baseline timeouts — small ✓); drain-wait caps are loader constants (episode 5 s / export ≤120 s) but actuals unverified |
| 7 | Studio opens embedded-blob file with no repair prompt | **UNVERIFIED** | Not attempted (coordinator-owned check; also moot this run — file contains 0 embedded blobs). Framing is exact-EOF with END/PRNT (§Artifact) |

Failure-of-#1-with-coverage note (A3 §4.4): rows 1 and 2 are recorded separately as instructed.
Here **both** fail, for different reasons: #1 fails on the orphan-gate tail even with B1's
drain-wait + negative cache live (1,122 instances), and #2 fails because embed was never armed.
Fixing the dispatch (`saveBytecodeIfNoDecompile:true`) addresses #2 without touching #1.

## `saveinstance_bytecode_extract` live attempt

Attempted via `tools.roblox.*` (namespace searched first): the running server's Code Mode
catalog **does not list** `saveinstance_bytecode_extract` — call returned
`Unknown tool 'roblox.saveinstance_bytecode_extract'`. Recorded as **LIVE-PENDING-restart**:
the running MCP server predates B2's tool registration in this namespace (the tool exists in
tree — targeted tests exercise it handler-level, 140-tool pins green). Walker counts stand in
its place; on this artifact the expected extract summary would be `plainPlaceholders:1136,
embeddedFound:0`, but that is the walker's number, not the tool's — not claimed as a tool result.

## Remaining gaps (honest)

1. **Embed live path: NOT exercised.** `siEmbedBcPlaceholder` emission (76-char wrap, md5+len
   header, encoder probe-once, b64 cache, negative-hit refetch-embed) has offline static/test
   coverage only. The B1 deviation that matters here: there is currently **no way** to arm
   embed without also setting the legacy-named `saveBytecodeIfNoDecompile:true` (which is
   harmless with a decompiler present, but undocumented as the embed switch). The
   getscripthash-only placeholder fallback anticipated in the brief is likewise unexercised
   live: on this executor `getscripthash` + `crypt.hash` are both present, so the
   `computeBcMd5` precondition would likely hold — but with embed inert, nothing proved it.
2. **Orphan-gate tail persists.** 1,122 orphan-gate placeholders concentrate at the
   ModuleScript column tail (longest run 234; last 1%-bucket 99.43% plain). Drain bounds
   (500 ms/capture, 5 s episode, ≤120 s export) evidently exhaust during a long tail episode
   and the export then degrades to counted placeholders per design — but at 2.48% total the
   <1% target needs that episode term cut by >60%. Budget terms are now 0, so budget is no
   longer the binding constraint; gate/drain tuning is.
3. **Result envelope lost.** All `ctx.scripts` counters (attempted, by-rung, histogram,
   drain telemetry, negative hits, capsEffective incl. rescaled budget) died with the shim
   timeout. Progress lines gave scriptsDone=61,238 at done (capture count incl. clones/
   retries as counted by the progress emitter — not a substitute for `attempted`).
4. **No hangs observed** this run: every wait completed; the ~270 s Source-column capture
   and frozen on-disk size mid-column are consistent with in-memory column buffering +
   B1 actually attempting decompiles (vs baseline's instant-placeholder window). Client
   stayed attached throughout (heartbeat fresh at every poll).
5. **LZ4-retrieved size and Studio open: unverified** (not in this cell's dispatch list /
   coordinator-owned respectively).

## Bugs found

- **Dispatch-spec embed key does not exist in shipped B1 (spec/tree contradiction).**
  `scripts.saveBytecodeIfNoDecompile:false` + "embed ON per B1 key" cannot both hold:
  embed gates solely on `saveBytecodeIfNoDecompile==true` (`roblox/loader.lua:11361`,
  `:9085`); no `embedBytecode`/`bytecodeEmbed` key exists in loader, host arg keys
  (`src/tools.ts:4484`), or tests. Effect this run: embed silently inert, bytecode coverage
  0% despite B1's embed code being present. Via the flat MCP schema an `embedBytecode` key
  would additionally be rejected `invalid_argument` (unknown `scripts` key) — the Code Mode
  options-nested wrapper passed it through and the loader ignored it.
- **Tail orphan-gate episode still burns ~1.1k instances.** Longest run 234 at the very end
  of the ModuleScript column; worst 1%-bucket 99.43% plain. The A1 mid-column catastrophe is
  fixed, but a tail episode that outlives the drain bounds still placeholders consecutively.
- **`saveinstance_bytecode_extract` missing from the running server's tool catalog**
  (`Unknown tool 'roblox.saveinstance_bytecode_extract'`) although B2 is in tree and tested —
  Code Mode namespace reflects the older running server; restart needed for live use.
- **Shim timeout still eats the result envelope** on multi-minute exports: dispatch returned
  `-32001` at ~60 s; all B1 counters (the run's primary instrumentation) were in that envelope.
  Progress lines saved the day partially (scriptsDone/elapsed), but `attempted`, histogram,
  drain and negative-cache telemetry are unrecoverable for this run.

## Did not work well

- I dispatched the spec's literal `saveBytecodeIfNoDecompile:false` after grepping and finding
  no separate embed key, instead of stopping to ask the coordinator before the single dispatch.
  Mailing RedMountain after dispatch preserved the run's B1-fix evidence but spent the one
  serialized run without embed. A pre-dispatch `question`/mail would have cost one round-trip
  and bought the embed evidence.
- The mid-run file-size freeze (~5.5 min at 33,667,674 B) looked like the fidelity-B3 stall;
  distinguishing "buffered Source column, captures running" from "dead job" required in-client
  `readfile` + progress-log archaeology. No cheap liveness signal (e.g. last-progress age in
  status) exists for a detached export.
- Bucket semantics at the tail are awkward: the worst bucket is 99.43% plain yet not "full",
  so the headline PASS on the window check understates how close the tail episode came to
  recreating the A1 signature at column end.

## Wishes

- One coordinator-authorized follow-up dispatch with `scripts.saveBytecodeIfNoDecompile:true`
  (the actual B1 embed switch) to exercise embed live + `saveinstance_bytecode_extract` after
  server restart — expected to close verdict rows 2 and the embed half of 6/7.
- Rename or alias the embed switch (`embedBytecode` as a true loader+host key, with
  `saveBytecodeIfNoDecompile` kept as legacy alias in `bytecodeMode` only) so the next
  dispatch spec cannot be unsatisfiable; pin it in `SI_SCRIPTS_ARG_KEYS` + loader tests.
- Detached-export result recovery: persist the final `ctx.scripts` envelope + capsEffective
  to a sidecar record on completion (the retrieve/R4 record path already exists host-side) so
  a shim timeout does not destroy the counters the export was instrumented to produce.
- A liveness heartbeat in `saveinstance_progress` during long Source-column captures
  (scriptsDone advancing was only visible at column granularity), plus last-progress age in
  `executor_status`, to distinguish buffering from stall without in-client probes.
- Drain-bound tuning data: with the envelope preserved next run, check whether the tail
  episode exhausted the 5 s episode bound, the 120 s export bound, or both — that decides
  whether <1% needs bigger drain allowance or faster orphan return (executor-side).

## Addendum: embed-on re-run (corrected dispatch — LOST to client detach + place change)

- **Label: ADDENDUM-BLOCKED.** The corrected embed-on dispatch was made exactly once, in the
  correct place, with the correct key — but the client detached mid-Source-column (~142 s in)
  and, when recovered, was in a different place. **No completed embed-on export exists; every
  embed/coverage number the brief asked for is UNVERIFIED by this addendum.** Prior results
  above are unchanged. This section appends; it does not rewrite them.
- **Option mapping (verified from loader code before dispatch):**
  `scripts.saveBytecodeIfNoDecompile:true` ⇒ `ctx.saveBytecode=true` (`roblox/loader.lua:11361`)
  arms the failure-only embed path (`siEmbedBcPlaceholder`, call sites `:9227` negative-hit and
  `:9529` final-failure; requires `capturedBc` + probe-proven md5 + `remainingMs>0`, else plain
  placeholder), while `ctx.bytecodeMode` (`:11434` = saveBytecode AND decompileFn==nil AND
  bytecodeFn~=nil) stays **false** with Frost's decompiler present — so no raw-bytecode-as-Source
  path is taken and successes are untouched.

### Sequence

| # | Step | Result |
|---|---|---|
| 1 | swarmmail_init + hivemind_find | DarkForest (already initialized); no prior learnings |
| 2 | Loader-semantics verification | mapping above; embed call sites `:9227`/`:9529`, raw path `:11434` gated off |
| 3 | bridge status + place check | Frost#4269 attached, pending 0, `PlaceId=13772394625` (Blade Ball) ✓ |
| 4 | Loader reload via `game:HttpGet('http://127.0.0.1:8787/loader.lua')` | ok, 560,814 B, 82 ms; new client key **Frost#5201** |
| 5 | **ONE** corrected `saveinstance_export` dispatch | `confirm:true, timeoutMs:3660000, client:"Frost#5201"`, options: `{root:"game", format:"binary", engine:"auto", maxInstances:200000, maxBytes:268435456, scripts:{mode:"decompile-or-placeholder", perScriptTimeoutMs:3000, saveBytecodeIfNoDecompile:true}}` — `timeBudgetMs` **omitted**. Dispatch 13:26:04.7Z (epoch 1797773164679). Shim timeout at ~60 s as expected; not re-dispatched |
| 6 | Polling | exportId **`si-17320080-178810`** (header: 310 classes / 152,948 instances); progress to `ModuleScript.ScriptGuid` 95,209/152,948 @ elapsed 17.5 s (13:26:22Z), scriptsDone=1701 — then Source-column capture |
| 7 | **Client detach** | lastSeenAt frozen **13:28:26Z** (~142 s after dispatch, mid-Source-column); bridge `clients:[]`, pendingJobs=0, all whitelisted tools capability-gated/no-client; `wait_for_client` timed out twice (30 s + 45 s); file mtime frozen at 16:56:22+03:30 for 6+ min ⇒ job provably dead (not a live shim-timeout case). RobloxPlayerBeta (pid 24448) + Frost processes still alive host-side |
| 8 | Recovery attempt (Frost executor, same client process) | `tools.frost.list_clients` → pid 24448 attached; re-pasted loader via Frost `execute_script` HttpGet → ok, 560,814 B, bridge client **Frost#5993** reattached/ready — **but `placeId=16044264830`, `gameId=4777817887`** (same Blade Ball universe, different place: lobby/sub-place). Confirmed again via bridge executor_execute |
| 9 | Decision | **Stopped.** Exporting here would not be the Blade Ball main-place run the verdict table is anchored to, and teleporting the player back was not authorized. No second export dispatch was made. Needs coordinator/human: return client to place 13772394625 (or explicitly authorize a 16044264830 run), then re-dispatch the identical options |
| 10 | `saveinstance_bytecode_extract` retry (once, on partial file) | Still `Unknown tool 'roblox.saveinstance_bytecode_extract'` — running server predates B2 in this namespace (LIVE-PENDING-restart, unchanged). Walker remains authoritative |

### Partial artifact (walker, read-only)

- **Path:** `%LOCALAPPDATA%\Frost\data\Workspace\.roblox-mcp\exports\si-17320080-178810.rbxl`
- **Size:** 33,680,872 B · **SHA-256:** `872b70de4451e144ba122532157947996940492b6081f060b36d903e62b52a5d`
- **Framing: FAIL (truncated, torn mid-chunk).** Header 310 classes / 152,948 instances; only
  205 INST + 2,261 PROP chunks landed; walk stops at a PROP body overrunning EOF (pos
  33,525,311: need 1,881,623 B, have 155,545 B); **no PRNT, no END** — not Studio-ready, whole-place
  totals unverified. Emitted classes are size-consistent up to the torn chunk (walker error is
  EOF overrun only, no parse error before it).
- **Emitted script sources:** LocalScript 895/895 real (157 distinct), Script 65/65 real
  (30 distinct), **ModuleScript 0 emitted** — the Source column chunk never completed/landed.
  Totals (emitted only): 960 sources, 960 real, 0 placeholders of any kind.
- **Embed decode-verify:** 0 `roblox-mcp-bc-b64/v1` blocks present to verify (md5+len+canonical
  b64 checks had no input). Bytecode uniques: 0. Total bytecode bytes: 0. Embed failures by
  reason (getscriptbytecode unavailable/timeout, encoder, orphan-gate skip): **unobservable** —
  the failure population (ModuleScript) was never emitted; the lost job envelope held the counters.

### Direct answers

- **Did the 1,122 orphan_gate tail instances now carry bytecode?** **UNKNOWN — unverified.**
  The ModuleScript column (where all 1,122 sat in the embed-off run) never landed in this
  dispatch's artifact. No claim either way is made.
- **Any embed failures counted by reason?** **Unobservable this dispatch** (0 ModuleScript
  sources emitted; envelope lost with the dead job). The counters exist in loader code
  (`bytecodeFetchTimeouts`, `bytecodeEncodeFailures`, `bytecodeSkippedOrphanGate`) but no
  completed run has surfaced them yet.
- **Bytecode coverage of all failures (target 100%):** UNVERIFIED (0 failures emitted).
- **Plain-placeholder rate (target <1%):** UNVERIFIED for embed-on (emitted-portion rate is
  0/960 but excludes ModuleScript entirely — meaningless as a place rate; not reported as one).
- **Longest plain run / window check:** UNVERIFIED for embed-on (no ModuleScript column).
- **Size deltas:** partial 33,680,872 B is a truncation artifact, not comparable to the
  105,032,274 B baseline or the 128,477,120 B embed-off completed run. No embed-on size exists.
- **Wall time:** dispatch→detach ≈ 142 s (13:26:04.7Z → lastSeen 13:28:26Z); no completion wall.

### Verdict-table rows — status after addendum (rows unchanged)

| # | Target | Row status with addendum numbers |
|---|---|---|
| 1 | Plain placeholders <1% | **FAIL (unchanged)** — embed-off completed run: 2.48%. Embed-on rate: UNVERIFIED (no completed run) |
| 2 | Bytecode coverage 100% | **FAIL (unchanged)** — embed-off: 0/1,136. Embed-on: UNVERIFIED (0 blocks emitted; column lost) |
| 3 | Window check | PASS stands on embed-off run (0 full buckets, run 234); embed-on UNVERIFIED |
| 4 | Wall within budget | Embed-off PASS stands (396 s); embed-on run died at ~142 s (detach, not budget) |
| 5 | Size / LZ4 | Embed-off reported stands; embed-on size does not exist; LZ4 still UNVERIFIED |
| 6 | Counter sanity | Still UNVERIFIED (both envelopes lost: shim timeout, then detach) |
| 7 | Studio | Still UNVERIFIED (coordinator-owned; partial file here could not pass regardless) |

### Addendum bugs / did-not-work-well / wishes

- **Bugs found:** (a) Client session expired mid-Source-column on the corrected run at ~142 s
  (same failure mode as fidelity-B3) — long captures remain exposed to heartbeat/session death;
  pending jobs do not survive it and the in-flight column chunk is torn mid-body. (b) The client
  changed place (13772394625 → 16044264830, same universe) during the detach window, so even a
  recovered client was not the anchored place — correctness requires re-verifying PlaceId after
  any recovery, not just reattachment. (c) `saveinstance_bytecode_extract` still absent from the
  running server catalog (Unknown tool, second confirmation).
- **Did not work well:** Recovery via Frost executor worked mechanically (loader re-pasted,
  bridge client restored in <1 min) but landed in the wrong place, converting a retryable
  infrastructure failure into a stop-and-escalate. The torn mid-chunk partial (vs fidelity-B3's
  clean chunk-boundary truncation) also suggests flushes land in larger buffered parts than the
  progress emitter implies — file growth is a lagging liveness signal.
- **Wishes:** Coordinator/human returns the client to Blade Ball place 13772394625 (or explicitly
  authorizes a universe-lobby run as non-comparable), then one identical re-dispatch
  (`saveBytecodeIfNoDecompile:true`, `timeBudgetMs` omitted) — the option mapping above is
  verified, so no further spec ambiguity remains. Server restart to surface
  `saveinstance_bytecode_extract` in the roblox namespace before that run, so extraction is
  verified live in the same session. A pre-dispatch PlaceId assertion + mid-run detach alarm
  (lastSeen age in status) would have caught both failure modes minutes earlier.
