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

## Addendum 2: embed-on re-run (attempt 2 — COMPLETED, embed exercised live, coverage 1.32%)

- **Place deviation (recorded):** this run exported **place 16281300371**, not the baseline
  place 13772394625. Both are Blade Ball (`gameId=4777817887`, same universe — verified live via
  executor_execute: placeId/gameId match coordinator bootstrap; signature controller
  `ReplicatedStorage.Assets.UI.HalloweenGacha` found by my scan; 10 players at verify time,
  coordinator reported 11 at bootstrap). Loader was bootstrapped by coordinator via Frost direct
  (Frost#6241); I re-verified attach, reloaded via HttpGet (560,814 B → new key Frost#6534), and
  dispatched the identical corrected options exactly once.
- **Comparability (quantified, not assumed):** instances 155,090 vs baseline 150,392 (+3.1%) and
  vs embed-off run 152,810; script sources 46,592 vs 45,819 (+1.7%); ModuleScript sources 44,865
  vs 44,838 (baseline) — near-identical; **distinct real hashes 26,829 — identical to the
  embed-off run**; total failure population **identical (1,136: orphan_gate 1,122 + failed 12 +
  race 2)**. Drift is concentrated in LocalScript count (1,641 here vs 936 baseline / 895
  embed-off — all real either way). Verdict: rates below are same-population rates and comparable
  to baseline/embed-off within place drift; denominators are this place's own counts.

### Artifact

- **Path:** `%LOCALAPPDATA%\Frost\data\Workspace\.roblox-mcp\exports\si-18063175-852635.rbxl`
- **Size:** 135,188,196 B · **SHA-256:** `ee142b8fcb2e47c35debb3db111a696fba99b38f1c89c6fe02ca4e81e266eefd`
- **Framing:** exact-EOF ✓ — 315 classes / 155,090 instances; 1 SSTR / 315 INST / 3,668 PROP /
  1 PRNT (155,090 pairs) / 1 END; 0 compressed chunks; walker ends exactly at EOF, no error.
- **Wall:** dispatch 13:38:27.7Z → saved-line 13:51:32Z; loader final `elapsedMs=784,963`
  (phase done, scriptsDone=62,820). Source column alone: ~583 s to `ModuleScript.Source`
  progress (vs 287 s embed-off) — embed capture/encode roughly doubled export wall. No detach
  this attempt; heartbeat fresh at every poll; pending 1→0 at completion. Client detach retry
  budget unused.

### Sources by class

| Class | Sources | Real | Distinct real | Placeholders |
|---|---:|---:|---:|---:|
| ModuleScript | 44,865 | 43,729 (97.47%) | 26,643 | 1,136 |
| LocalScript | 1,641 | 1,641 (100%) | 158 | 0 |
| Script | 86 | 86 (100%) | 29 | 0 |
| **Total** | **46,592** | **45,456 (97.58%)** | **26,829** | **1,136** |

### Placeholders by reason — plain vs bytecode-carrying (walker, every embed decode-verified)

| Reason | Total | Plain (no bytecode) | Embedded (verified) |
|---|---:|---:|---:|
| `decompile_timeout_orphan_gate` | 1,122 | **1,121** | 1 |
| `decompile_failed` | 12 | 0 | 12 |
| `decompile_timeout_race` | 2 | 0 | 2 |
| `decompile_timeout_alloc_exceeded` / `_budget_exhausted` | 0 | 0 | 0 |
| **Total failures** | **1,136** | **1,121** | **15** |

- **Decode-verify (every block): 15/15 PASS** — strict standard-alphabet b64, canonical
  round-trip (`Buffer.toString('base64')` equality), decoded length == `bytecode-len`, md5 ==
  `bytecode-hash`. 0 verify failures. This proves the Luau embed emission + A2 §8 contract live
  on this executor (encoder proven, format parseable by an independent walker).
- **Deduped bytecode uniques:** 15 (all distinct hashes; no clone-sharing among embedded —
  unique bytes == per-instance bytes). **Total bytecode bytes: 3,658,767** (raw, pre-b64).
- **Bytecode coverage of ALL failures: 15 / 1,136 = 1.32%** (target 100% — **FAIL**).
  **Direct answer: NO, the orphan_gate tail did not get bytecode** — 1,121 of 1,122 remain
  plain. What embedded is exactly the ladder-exhausted population (failed 12 + race 2, all
  carry verified bytecode) plus 1 orphan_gate instance.
- **Mechanism (loader code, consistent with the numbers):** embed requires `capturedBc`
  (`siEmbedBcPlaceholder`, loader.lua:9085ff). Ladder-exhausted failures capture bytecode via
  capture-once for retries, so they embed. Orphan-gate exits return a placeholder **before**
  the ladder/capture stage, and on `getscripthash` executors the key race never fetches
  bytecode (`bc0` retention exists only on the bytecode+hash fallback path, §1.2) — so
  `capturedBc` is nil at gate exit and embed returns nil. The 1 embedded orphan_gate instance
  is the exception consistent with a retained `capturedBc` on that capture. This is the
  getscripthash-only gap: embed coverage is bounded by "failures that reached the ladder",
  not by encoder/fetch health. (Envelope counters `bytecodeFetchTimeouts`/
  `bytecodeEncodeFailures`/`bytecodeSkippedOrphanGate` were again in the lost shim-timeout
  envelope — walker-visible failure reason for all 1,121 plain is exclusively orphan_gate;
  no encode/fetch failure is separately observable in the artifact.)
- **Plain-placeholder rate: 1,121 / 46,592 = 2.41%** (target <1% — **FAIL**, marginally better
  than embed-off 2.48% only by the 15 embeds; the rate problem is the orphan-gate tail, unchanged).
- **Window check:** longest plain run **234** (ModuleScript indexes 44,467–44,700, tail — same
  signature as embed-off); **0/100 buckets full**; worst bucket 99.28% plain. PASS on the
  letter of A3 §4.4, same near-miss caveat.
- **Size deltas:** vs baseline 105,032,274 B: **+30,155,922 B (+28.7%)**; vs embed-off
  128,477,120 B: **+6,711,076 B (+5.2%)**. Attribution (walker): embedded slice = 3,658,767 B
  raw bytecode → ~4.9 MB base64+wrapped in-column; remainder is place drift (155,090 vs 152,810
  instances; LocalScript real bytes 6,016,171 vs 4,299,740 embed-off; ModuleScript real bytes
  89,198,028 vs 88,591,871). Comparability caveat: different match place — size delta is NOT a
  pure embed-cost measurement.
- **Extract-tool retry:** `saveinstance_bytecode_extract` once on the new file →
  `Unknown tool 'roblox.saveinstance_bytecode_extract'` (running server still pre-B2 in this
  namespace; LIVE-PENDING-restart unchanged). Walker summary above is authoritative; expected
  tool summary if it were listed: sourcesScanned 46,592, placeholdersSeen 1,136,
  plainPlaceholders 1,121, embeddedFound 15, extracted/uniqueBytecode 15, verifyFailed [].

### Verdict-table rows — updated with attempt-2 numbers

| # | Target | Updated status |
|---|---|---|
| 1 | Plain <1% | **FAIL** — embed-on this place: **2.41%** (1,121/46,592). Embed moved only 15 instances; orphan-gate tail is the whole term |
| 2 | Coverage 100% | **FAIL** — **1.32%** (15/1,136), but embed path now **proven live end-to-end** (15/15 decode-verified) for ladder-exhausted failures. Gap is structural: orphan-gate exits have no `capturedBc` on getscripthash executors |
| 3 | Window | PASS stands (0 full buckets, run 234), embed-on confirmed |
| 4 | Wall ≤ effective budget | PASS — completed 784,963 ms loader elapsed (no budget placeholders) |
| 5 | Size reported; LZ4 ≤~16% | Reported: 135,188,196 B (+28.7% vs baseline, +5.2% vs embed-off, drift-caveated). LZ4 still UNVERIFIED (no retrieve run) |
| 6 | Counter sanity | Envelope still lost to shim timeout; walker proxies: attempted ≥ 26,829 distinct real + failed uniques; orphan_gate instances 1,122 (small vs 16,653 baseline ✓) |
| 7 | Studio | Still UNVERIFIED (coordinator-owned) |

### Addendum 2 bugs / did-not-work-well / wishes

- **Bugs found:** (a) **Orphan-gate placeholders cannot embed on getscripthash executors** —
  gate exit precedes bytecode capture and the hash-key path retains no `bc0`, so the dominant
  failure class (98.8% of failures) is structurally excluded from embed despite
  `saveBytecodeIfNoDecompile:true`. Coverage ceiling with current B1 logic ≈ ladder-exhausted
  failures only (here 15/1,136). Fix direction for a future cell: at orphan-gate exit, when
  embed is on, do one raced key-pool `getscriptbytecode` capture (bounded, counted) before
  emitting — or retain bytecode from the key race on the hash path too. (b) Embed cost is
  substantial even at 15 embeds' worth of *captures*: wall 396 s → 785 s is mostly place drift
  + capture-once attempts on failed uniques (scriptsDone 62,820 vs 61,238 embed-off captures
  at higher per-capture cost) — embed-on pricing needs the envelope histogram to attribute.
  (c) `saveinstance_bytecode_extract` still Unknown tool on the running server (third confirmation).
- **Did not work well:** The shim timeout again destroyed the `ctx.scripts` envelope — precisely
  the counters (`bytecodeSkippedOrphanGate`, `bytecodeFetchTimeouts`, drain telemetry) needed to
  confirm mechanism (a) from loader counters instead of walker inference. Polling took ~13 min of
  wall-clock babysitting with only heartbeat/pending as liveness signals.
- **Wishes:** Persist the job envelope to a sidecar record on completion (repeated from Addendum —
  now the third run priced by its absence). Server restart so the extract tool is live-listed;
  then extract over `si-18063175-852635.rbxl` should reproduce walker numbers exactly
  (15 sidecars) as a cross-check. A B1-fix cell for gate-exit embed capture, sized by the
  1,121-instance term measured here.

## Addendum 3: embed-on re-run (attempt 3, orphan-capture fix — COMPLETED, coverage 99.91%)

- **Fix under test:** shared `emitFailurePlaceholder` captures bytecode before EVERY failure
  exit (orphan_gate included; raced 250 ms key-pool capture; negative-cache bytecode retention
  ≤256 KiB/entry, ≤32 MiB total). Loader served via HttpGet measured **570,013 B** (attempt 2:
  560,814 B) — fix present in the reloaded client (Frost#7499 after reload takeover).
- **Preconditions:** bridge re-attached (Frost#6534 → #7499 post-reload), place re-verified
  before dispatch: `placeId=16281300371`, `gameId=4777817887`, 10 players,
  `ReplicatedStorage.Assets.UI.HalloweenGacha` signature present. Same place as attempt 2
  (baseline-place deviation from the main report carries over unchanged).
- **Dispatch (exactly one):** `saveinstance_export`, `confirm:true`, root `game`, binary/auto,
  maxInstances 200000, maxBytes 268435456, **`timeBudgetMs` omitted**, `perScriptTimeoutMs 3000`,
  `saveBytecodeIfNoDecompile:true`. Shim timeout at ~60 s as expected; not re-dispatched. No
  detach this attempt (heartbeat fresh at every poll).
- **Polling/wall:** exportId `si-19133282-118034`; mid-Source progress emit seen (new in fixed
  loader: scriptsDone=10,604 @194 s, then a long silent capture stretch ~9 min with heartbeat
  alive — per-gate captures extending the tail episode); flush at 17:39:00+03:30; saved-line
  seq 4 at 14:09:00Z; loader `phase:"done"` elapsedMs **762,377** (scriptsDone=62,676).
  Wall dispatch (13:56:17.7Z) → saved ≈ **762 s** (attempt 2: 785 s — captures did not extend
  total wall vs attempt 2 despite ~1.1k additional embeds; within place-drift variance).

### Artifact

- **Path:** `%LOCALAPPDATA%\Frost\data\Workspace\.roblox-mcp\exports\si-19133282-118034.rbxl`
- **Size:** 144,008,951 B · **SHA-256:** `a86db91daebca226d3eca5a6ac53d8096522c03ed1f150905c279cbc9191b58c`
- **Framing:** exact-EOF ✓ — 315 classes / 153,622 instances; 1 SSTR / 315 INST / 3,668 PROP /
  1 PRNT (153,622 pairs) / 1 END; 0 compressed chunks; walker ends exactly at EOF.
- **Comparability vs attempt 2:** instances 153,622 vs 155,090 (−0.9%); script sources 46,520
  vs 46,592 (−72); distinct real 26,828 vs 26,829; ModuleScript sources 44,862 vs 44,865.
  Failure population near-identical: orphan_gate **1,122 = 1,122**, failed 12 = 12, race 3 vs 2
  (one extra ladder timeout; total failures 1,137 vs 1,136). Same-population comparison holds.

### Sources by class

| Class | Sources | Real | Distinct real | Placeholders |
|---|---:|---:|---:|---:|
| ModuleScript | 44,862 | 43,725 (97.47%) | 26,642 | 1,137 |
| LocalScript | 1,567 | 1,567 (100%) | 158 | 0 |
| Script | 91 | 91 (100%) | 29 | 0 |
| **Total** | **46,520** | **45,383 (97.56%)** | **26,828** | **1,137** |

### Placeholders by reason — plain vs embedded (THE headline)

| Reason | Total | Plain | Embedded (verified) |
|---|---:|---:|---:|
| `decompile_timeout_orphan_gate` | 1,122 | **1** | **1,121** |
| `decompile_failed` | 12 | 0 | 12 |
| `decompile_timeout_race` | 3 | 0 | 3 |
| alloc/budget reasons | 0 | 0 | 0 |
| **Total** | **1,137** | **1** | **1,136** |

- **Orphan-gate embedded: 1,121 / 1,122** (attempt 2: 1/1,122; embed-off: 0/1,122). The
  orphan-capture fix closed the structural gap exactly as designed.
- **Decode-verify (every block): 1,136 / 1,136 PASS** — strict alphabet, canonical b64
  round-trip, length == `bytecode-len`, md5 == `bytecode-hash`; 0 verify failures.
- **Coverage of ALL failures: 1,136 / 1,137 = 99.91%** (target ~100% — PASS within one instance).
- **Plain-placeholder rate: 1 / 46,520 = 0.0021%** (target <1% — **PASS** by two orders of
  magnitude; A3 §2.4's conditional guarantee is met on this place/population).
- **Longest plain run: 1** (the single plain instance, ModuleScript column index 44,813).
  Longest any-placeholder run: 234 (same tail positions as attempts 1–2 — now embedded, so the
  data-loss window is gone). Plain buckets: 0 full; worst bucket 0.24% plain.
- **Bytecode uniques: 1,089** distinct hashes; **unique bytecode bytes 11,484,090**;
  per-instance embedded bytes 11,533,415 (clone dedup saved only ~49 KB — embedded clones are
  rare; unique≈instances here because orphan-gate failures are mostly distinct uniques).
- **Size deltas:** vs attempt 2 (135,188,196 B): **+8,820,755 B (+6.5%)** — embedded slice now
  ~11.5 MB raw bytecode (~15 MB b64+wrapped in column) vs 3.66 MB attempt 2, partially offset by
  drift (fewer instances); vs baseline 105,032,274 B: +38,976,677 B (+37.1%), which also carries
  B1's recovered real sources (distinct real 26,828 vs baseline 19,873) and is not embed cost alone.
- **The 1 remaining plain placeholder:** reason `decompile_timeout_orphan_gate`, isolated
  (run length 1), near column tail (index 44,813/44,862). Cause **UNVERIFIED** — the job
  envelope (new `captureUnavailable`/`skippedBudget`-style counters) was again lost to the
  shim timeout; walker proxy candidates are raced-capture timeout at that capture or a
  budget/retention skip in `emitFailurePlaceholder`. It is the only plain placeholder in
  46,520 sources, so attribution does not affect any verdict row.

### Verdict rows — final status with attempt-3 numbers

| # | Target | Final |
|---|---|---|
| 1 | Plain <1% | **PASS** — 0.0021% (1/46,520) |
| 2 | Coverage 100% | **PASS (99.91%)** — 1,136/1,137 verified embedded; orphan_gate 1,121/1,122 |
| 3 | Window | PASS — longest plain run 1; longest any-placeholder run 234 all embedded |
| 4 | Wall ≤ budget | PASS — 762,377 ms, no budget placeholders |
| 5 | Size / LZ4 | Reported 144,008,951 B. LZ4 still UNVERIFIED (no retrieve this cell) |
| 6 | Counters | Envelope still lost (shim); walker proxies all favourable |
| 7 | Studio | Still UNVERIFIED (coordinator-owned) |

### Extract-tool retry + addendum-3 bugs/wishes

- **Retry:** `saveinstance_bytecode_extract` once on `si-19133282-118034.rbxl` →
  still `Unknown tool 'roblox.saveinstance_bytecode_extract'` (server restart still pending;
  fourth confirmation). Expected summary when listed: sourcesScanned 46,520,
  placeholdersSeen 1,137, plainPlaceholders 1, embeddedFound 1,136, extracted/uniqueBytecode
  1,089, verifyFailed [] — walker numbers, not tool output.
- **Bugs found:** none in the fix path on this run — orphan capture fired for 1,121/1,122 gate
  exits and every embed verified. Residual: 1 plain orphan_gate instance with unattributable
  cause (envelope lost). The long silent Source stretch (~9 min without progress emit after
  the mid-column emit) remains a liveness-signal wart, now with heartbeat as the only proof.
- **Did not work well:** fourth consecutive run whose `ctx.scripts` envelope died with the shim
  timeout — the counters that would attribute the single remaining plain placeholder
  (`captureUnavailable` vs budget skip) are precisely the ones lost. Wall attribution of embed
  cost (captures on ~1.1k uniques) likewise stays inference.
- **Wishes:** (1) Sidecar-persist the result envelope (now the only missing instrument; every
  walker-visible target in A3 §4.4 is met without it). (2) Server restart + extract over
  `si-18063175-852635.rbxl` (15 sidecars) and this file (1,089 uniques) as the B2 live
  cross-check. (3) Coordinator Studio-open check on this file to close row 7 — it carries 1,136
  embedded comments, the exact shape A2 §9.2 gated on.
