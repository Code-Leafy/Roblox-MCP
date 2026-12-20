# Bytecode recovery — orphan-gate fix, retry sweep, host extraction (B1/B2 design)

- **Cell:** `roblox-mcp-8bybl8-mxvujgcfjqj` · **Epic:** `roblox-mcp-8bybl8-mxvujgav1ab` · **Coordinator:** RedMountain
- **Status:** docs-only design, offline. No tracked edits proposed here; B1/B2 are frozen
  implementation checklists (§4) for later cells. No live client was contacted for this cell.
- **Inputs:** A1 `bytecode-root-cause.md` (15,232-instance orphan window, 8 knobs §6, sensitivity
  §5); A2 `bytecode-storage-design.md` (embed-base64 pick, `roblox-mcp-bc-b64/v1` contract §8,
  counters §7, inert-when-decompiler bug `loader.lua:10941`); `roblox/loader.lua` capture path
  (`siCaptureScript :8881–9143`, `siNewCtx :10901/:10941`, envelope `:10911/:10843`);
  `src/tools.ts` decompile/bytecode/saveinstance surface; `src/probe/requirements.ts`;
  `fidelity2-lz4-design.md` (host LZ4 chunk recompressor in retrieve, dual-mode walker §7).
- **SURFACE DECISION (flagged, §3):** recovery ships as **one NEW tool,
  `saveinstance_bytecode_extract`** (+1 ⇒ **140 registered**, startup-listed **76 → 77** on win32,
  gated unchanged at 63; §3.4 pin table). Host-only extraction in v1; **no re-decompile mode, no
  loader job, protocol `"14"` unchanged** (`src/bridge.ts:217`, `roblox/loader.lua:1189`).

## 0. Frozen decisions (implementers do not re-decide)

| # | Decision | Where |
|---|---|---|
| D1 | Orphan gate becomes **drain-wait**, never instant placeholder-skip; hash-key cache lookup always runs before any orphan skip | §1.1–1.3 |
| D2 | **Separate orphan pools** for key/fetch races vs decompile races (cap 4 each); key-pool exhaustion degrades to "no key", never to a placeholder by itself | §1.2 |
| D3 | **Negative cache** keyed by bytecode hash; clones of a failed unique regenerate the placeholder with no decompile race | §1.4 |
| D4 | Timeout reasons split into `…_alloc_exceeded` / `…_budget_exhausted` / `…_race` / `…_orphan_gate` (all keep the `decompile_timeout_` prefix) | §1.5 |
| D5 | Alloc floor **200 ms → 1,000 ms**; retry ladder **1 s → 3 s → min(callerCap,10 s)** (§2.2) | §1.6, §2 |
| D6 | Estimator counts **attempted** uniques (increment *before* rung 1), not successes | §1.7 |
| D7 | Budget **rescaled after enumeration**; hard cap **1,800 s → 3,600 s** on both sides; `timeBudgetMs=600000` is the auto sentinel | §1.8, §2.3 |
| D8 | Template key **demoted**: place-root singletons skip it; length-only verify abolished (mandatory hash) | §1.9 |
| D9 | `saveBytecodeIfNoDecompile` embed path (A2 §5) lands in B1 as a *separate* path; `bytecodeMode` raw path unchanged; A2 default **OFF** stays | §1.10 |
| D10 | Retries decompile **captured bytecode** (captured once per failed unique), with an immediate-error circuit breaker back to `decompile(inst)` | §2.2 |
| D11 | Host recovery = new server-side `saveinstance_bytecode_extract`; dynamic-listing deltas pinned in §3.4; protocol `"14"` impact **none** | §3 |

Ordering invariant for every capture (B1 must preserve this exact pipeline, §1.3): hash lookup →
hash-cache hit → negative-cache hit → (demoted) template → budget checks → drain-wait →
estimator increment → rung ladder → negative-store/embed-or-plain placeholder. **No stage may
return a placeholder before the two cache stages have had their chance** — that ordering bug is
the A1 window.

## 1. Orphan-gate fix and the 8 B1 knobs

Current loci (verified in tree): `pruneOrphans` closure `:8899–8911` and `raceSpawn :8912–8931`
inside `siCaptureScript`; shared orphan append `:8926–8928`; hash gate `:8935`; template fetch
skip `:8993`; budget block `:9039–9066` (ratio `:9049–9054`, exhausted `:9055–9057`, floor
`:9066`); orphan placeholder `:9068–9071`; decompile race `:9074–9076`; success-only
`uniquesSeen` increment `:9080`; success-only stores `:9110–9122`; race-timeout placeholder
`:9127`; counters init `:10911`; dedupe tables `:10912–10918`; `expectedScripts` increment
`:10326`; enumeration end `:10357–10360`; capture call site `:10388`; `siCheckDeadline
:9871–9875`; `ctx.yieldSlice` builder `:9877–9894` (real `TASK.wait()` — the drain loop must use
`ctx.yieldSlice()`, never a second busy-wait; the `:9883–9885` comment records why a wait-less
spin starves the child).

### 1.1 Knob 1 — drain-wait replaces placeholder-skip (`:8935`, `:8993`, `:9068–9071`)

New behavior at the decompile gate (`:9068`): if the decompile pool is at cap, **wait** for it to
drain below cap instead of returning a placeholder. Frozen parameters (literal `ctx` fields set in
`siNewCtx`, no new top-level locals — the 200-local budget, A2 §4):

| Parameter | Value | Meaning |
|---|---|---|
| `ORPHAN_CAP` per pool | 4 (unchanged number) | gate threshold, now per-pool (D2) |
| `DRAIN_PER_CAPTURE_MS` | 500 | max wait for one capture's gate check |
| `DRAIN_PER_EPISODE_MS` | 5,000 | max continuous gate-closed episode served by waiting; episode = pool ≥ cap continuously, tracked via `ctx.orphanEpisodeSinceMs[pool]` set on first ≥cap observation, cleared on <cap |
| `DRAIN_EXPORT_BUDGET_MS` | `min(120000, floor(0.2 × effectiveBudgetMs))` | per-export total drain-wait allowance, computed at the §1.8 rescale point (captures only run during serialize, after enumeration, so the effective budget is known) |

Drain loop (inside `siCaptureScript`, beside `raceSpawn`):

```lua
local function drainWait(pool)  -- returns true if pool < cap when done
  if pruneOrphans(pool) < 4 then return true end
  local deadline = math.min(osClockMs() + 500,
    (ctx.orphanEpisodeSinceMs[pool] or osClockMs()) + 5000,
    osClockMs() + (ctx.drainBudgetRemainingMs or 0),
    (ctx.startMs or 0) + (ctx.timeBudgetMs or 0) - 250)  -- keep 250ms reserve
  while pruneOrphans(pool) >= 4 and osClockMs() < deadline do
    ctx.yieldSlice()
  end
end
```

(Implementer records `waitStartMs` before the loop, computes `waitedMs` from it after, deducts it from
`ctx.drainBudgetRemainingMs` regardless of outcome, and updates `drainWaits` /
`drainWaitMsTotal` / `drainWaitMsMax` only when the loop iterated ≥1 time. Short-circuit order
matters: if `ctx.drainBudgetRemainingMs <= 0`, return false immediately — `drainBudgetExhaustedEpisodes`
incremented once per episode, not per capture.)

Outcomes: drained → proceed to the ladder normally. Not drained within bounds → placeholder with
reason `decompile_timeout_orphan_gate` (§1.5), counter `orphanSkipped` +1, **no negative-cache
store** (nothing was attempted; the next clone retries fresh — this is the cross-clone recovery
sweep, §2.1), **no estimator increment**. If the drain loop observes `remainingMs <= 0` first, the
reason is `decompile_timeout_budget_exhausted`, not orphan-gate (budget check §1.3 runs first, so
this is only reachable via the 250 ms reserve — either reason is acceptable there, but the counter
must match the emitted string).

Why bounded three ways: a per-capture-only bound would charge 500 ms × every instance in a
hang-forever episode (≈45,819 × 0.5 s worst case — worse than today's instant placeholders). The
episode bound caps one poisoning at 5 s of explicit waiting; the export budget caps the total at
≤120 s. After both are spent the export degrades to today's behavior *for that episode only*,
with a distinct reason — and because the hash/negative stages run before the gate (D1), cached
and previously-failed clones are still served through a closed gate. That last property is what
makes a 100%-placeholder window structurally impossible for cache-servable instances (§4.3 test).

### 1.2 Knob 8 (done first) — orphan isolation + key-race retention (`:8925–8928`, `:8934–8955`)

`raceSpawn(fn, timeoutMs, pool)` gains a pool argument (`"key"` | `"decompile"`); orphans append
to `ctx.scriptOrphansKey` / `ctx.scriptOrphansDecompile` (both initialized `:10918` area, replacing
the single `ctx.scriptOrphans`). `pruneOrphans(pool)` takes the pool. Lying sites:

- **Hash-key race** (`:8936`, cap `min(250, perScriptTimeoutMs)` at `:8934` — **cap unchanged**):
  old code skipped the race entirely at `pruneOrphans() >= 4` (`:8935`), which also skipped the
  cache lookup for *clean* instances. New: if key pool ≥ 4, `dedupeKey = nil`,
  `keySkippedOrphanGate` +1, continue; the negative cache is hash-keyed (§1.4), so a keyless
  capture simply proceeds to the template stage; **never a placeholder from this stage**.
  Key-race timeout: `keyRaceTimeouts` +1, `dedupeKey = nil`, continue (unchanged semantics,
  now counted). Key orphans can no longer close the decompile gate, and decompile orphans can no
  longer deny cache lookups.
- **Bytecode retention (knob 8 second half):** when the key race's bytecode+hash fallback fetches
  `bc0` (`:8944`), retain it in a capture-local `capturedBc`/`capturedBcLen`. Downstream consumers
  reuse it instead of refetching: template verify (`siFetchBcIdentity :8992`), retry capture
  (§2.2), embed fetch (§1.10). One bytecode string alive per capture, freed on return — no cache
  growth. When `getscripthash` is present no `bc0` exists and downstream stages fetch as today
  (raced, key pool).
- **Template-verify and embed fetches** race on the **key pool** (they are fetches, not
  decompiles) with their existing 250 ms caps; skipped (not drained) at key-pool ≥ 4, counted
  (`templateSkippedOrphanGate` / existing A2 `bytecodeSkippedOrphanGate`).

### 1.3 Pipeline order (normative, per capture)

```
total++
noscripts shortcut (unchanged :8888)
KEY stage (§1.2) -> dedupeKey?, capturedBc?
if dedupeKey and dedupeHit            -> return cachedSrc        (dedupHits++)
if dedupeKey and negativeHit (§1.4)   -> embedded-or-plain placeholder(neg.reason); RETURN
TEMPLATE stage (§1.9, demoted)        -> return cachedTpl        (templateHits++)
BUDGET stage:
  remainingMs <= 0                    -> placeholder(decompile_timeout_budget_exhausted)
  remainingMs < cap1 (§1.6)           -> placeholder(decompile_timeout_alloc_exceeded)
DRAIN stage (§1.1, decompile pool)    -> placeholder(decompile_timeout_orphan_gate) on failure
ESTIMATOR: attempted++ (§1.7, first-seen key or keyless)
LADDER (§2.2): rung1 decompile(inst) -> [bc capture] -> rung2 decompile(bc|inst) -> rung3
  success (any rung)                  -> store dedupe+template caches as today (:9110-9122 shape,
                                         minus length-only meta §1.9); uniquesSeen++; RETURN src
  finished-with-error (any rung)      -> final failure decompile_failed (§2.2 immediate-error rule)
  all rungs timed out                 -> final failure decompile_timeout_race
FINAL FAILURE: negative-store (keyed only) -> embed if §1.10 applies -> placeholder(reason)
```

Class-`Script` `server_only` returns stay exactly where they are today (`:9056`, `:9069`,
`:9129`, `:9138`, `:9141` shape) — B1 does not refactor server-script handling; where a split
reason replaces a `decompile_timeout` placeholder, the `Script` branch still returns
`server_only` first.

### 1.4 Knob 2 — negative cache (`:9086–9122` stores successes only today)

New table `ctx.scriptNegative[key] = { reason, attempts, bcHash, bcLen }`, `bcHash`/`bcLen` from
the retry capture (§2.2) or `capturedBc` when present, else nil. Bounded separately from the
32 MiB source cache: count-capped at 8,192 entries with the same oldest-half eviction idiom as
`siStoreCache` (own order array + head pointer on `ctx`), so ~38 MB of failed-unique bytecode
metadata can never evict real sources and is never itself stored (metadata only — **never the
bytecode bytes**; clones refetch for embedding, below).

- **Store:** only on *final* failure (all rungs exhausted or finished-with-error), only when
  `dedupeKey ~= nil`. Keyless failures: `negativeSkippedNoKey` +1, no store (a keyless clone
  re-attempts — residual, §2.4). Counter: `negativeStores`.
- **Hit:** in the pipeline before template (§1.3). `negativeHits` +1; regenerate the
  **per-instance** placeholder text (`siScriptPlaceholder :8838` embeds the instance path, so
  text is rebuilt per clone as today) with the stored reason. If embed is active (§1.10,
  `saveBytecodeIfNoDecompile=true`): refetch bytecode raced on the key pool (reuse
  `capturedBc` when this capture's key race fetched it — hash equality with `neg.bcHash` is then
  free), verify `md5(bc) == neg.bcHash` when both known, embed per A2 §2. Refetch failure →
  plain placeholder with the stored reason, `bytecodeFetchTimeouts` +1 (A2 counter reused).
  **No decompile race is spawned on a negative hit, on either branch.** Clones of a failed
  unique therefore cost one key race + at most one bytecode fetch, never a rung ladder — the
  pathological-unique cost is bounded at one ladder regardless of clone factor (A1 §6.2).

### 1.5 Knob 3 — split timeout reasons + counters (`:9057`, `:9070`, `:9127`; envelope `:10911`, `:10843`)

Frozen reason strings (all keep the `decompile_timeout_` prefix so prefix-counting consumers and
A1-style walkers keep working):

| Reason | Emitted at | Counts into |
|---|---|---|
| `decompile_timeout_budget_exhausted` | `remainingMs <= 0` (old `:9057`) | `timeoutsByReason.budget_exhausted`, `budgetSkipped` |
| `decompile_timeout_alloc_exceeded` | `0 < remainingMs < cap1` — cannot afford even rung 1, no spawn (new check, §1.3) | `timeoutsByReason.alloc_exceeded`, `budgetSkipped` |
| `decompile_timeout_orphan_gate` | drain-wait exhausted (old `:9070`) | `timeoutsByReason.orphan_gate`, `orphanSkipped` |
| `decompile_timeout_race` | final rung raced out (old `:9127`) | `timeoutsByReason.race` |

`timeoutsByReason` counts **instances by final reason** (one increment per placeholder emitted,
in the existing `placeholder()` closure `:8883–8887` keyed by the exact string — the
`ctx.scripts.placeholders{}` map then mirrors it for free). `orphanSkipped` and `budgetSkipped`
are A1's requested names and are **mirrors computed at envelope build** (`siSuccessResult`,
beside `:10843`): `orphanSkipped = timeoutsByReason.orphan_gate`,
`budgetSkipped = alloc_exceeded + budget_exhausted`. They are not independently incremented
(single source of truth, no drift).

Full new `ctx.scripts` envelope fields (all additive; existing fields unchanged):

| Field | Meaning |
|---|---|
| `attempted` | Distinct uniques attempted (estimator numerator, §1.7); A1's `attempted` name |
| `attemptsTotal`, `attemptsByRung[1..3]`, `successesByRung[1..3]` | Every ladder race spawned / succeeded, per rung (Lua seq tables) |
| `timeoutsByReason{alloc_exceeded,budget_exhausted,race,orphan_gate}` | §1.5 |
| `orphanSkipped`, `budgetSkipped` | Mirrors (above) |
| `drainWaits`, `drainWaitMsTotal`, `drainWaitMsMax`, `drainBudgetExhaustedEpisodes`, `orphanGateEpisodes` | §1.1 telemetry; `orphanGateEpisodes` = transitions into pool ≥ cap observed at a gate check |
| `orphanPeakKey`, `orphanPeakDecompile` | Peak live orphans per pool (updated in `raceSpawn` append + prune) |
| `keyRaceTimeouts`, `keySkippedOrphanGate`, `templateSkippedDemoted`, `templateSkippedOrphanGate` | §1.2/§1.9 |
| `negativeHits`, `negativeStores`, `negativeSkippedNoKey` | §1.4 |
| `bytecodeRetryAttempts`, `bytecodeRetrySuccess`, `bytecodeRetryUnsupported` | §2.2 overload circuit breaker |
| `decompileDurationHistogram` | §1.6 below |
| A2 §7 `bytecodeCaptured/Bytes/Instances/DedupeHits/EncodeMs/FetchTimeouts/EncodeFailures/SkippedOrphanGate` | §1.10 (A2 names verbatim, incl. `bytecodeBytes` = Σ `#bc` over captured uniques) |
| `budgetRescaled` (bool) | §1.8; requested/effective live in `capsEffective` (`:10836–10840` gains `timeBudgetRequestedMs`) |

### 1.6 Knob 4 — alloc floor 200 ms → 1,000 ms + duration histogram (`:9066`, `:9039–9066`)

Frozen cap computation (replaces `:9066`'s `max(200, allocMs)` override — the knob that silently
replaced a caller's 3,000 ms with 200 ms at scale and *raised* sub-200 ms caller caps):

```lua
callerCap = ctx.perScriptTimeoutMs or 3000            -- 0..30000, clamp :10891-10893 unchanged
floor1    = math.min(1000, callerCap)                 -- callerCap==0 -> 0 (attempts disabled, preserved)
cap1      = allocMs < floor1 and floor1 or math.min(allocMs, callerCap)
if capturedBcLen ~= nil and capturedBcLen > 65536 then -- size class L, known pre-race
  cap1 = math.min(math.max(cap1, 2000), callerCap)     -- only bites when callerCap >= 2000
end
```

`allocMs` itself stays `floor(remainingMs / remainingUniques)` (`:9059`) over the §1.7 estimator.
At A1 place scale `allocMs` ≈ 13–30 ms, so `cap1 = 1,000` (or 2,000 for known-large) — the floor
*is* the policy, as A1 §6.4 says, but now it is the rung-1 cap of a ladder (§2.2), not the only
attempt. A caller cap below 1,000 ms always wins over the floor (no silent raise — the `:9066`
inverted edge is abolished); a caller cap of 0 keeps today's degenerate immediate-timeout
behavior. `perScriptTimeoutMs` raising alone still cannot exceed the ladder ceilings (§2.2) —
documented in the tool description update (§4 B1.3), closing A1's caller-knob trap honestly
instead of by accident.

**Duration histogram** (new; every *finished* decompile race, success or error-string, samples
`floor(osClockMs() - raceStartMs)` into `ctx` accumulator arrays — appends only, ~U integers;
timed-out races increment `censoredTimeouts` and are **excluded** from percentiles, disclosed by
the separate count):

```
decompileDurationHistogram = {
  count, censoredTimeouts,
  buckets = { le25, le100, le250, le500, le1000, le3000, gt3000 },  -- finished attempts
  p50Ms, p95Ms, p99Ms   -- nearest-rank over the sorted samples; keys omitted when count==0
}
```

Percentiles are computed once at envelope build (sort a copy of the samples beside `:10843`;
never per capture). This is the instrument A1 §6.3 wished for: one place-scale export fixes
E[T] and every rung cap empirically. Note the histogram measures *race* durations including
error-string finishes; `successesByRung` splits outcomes.

### 1.7 Knob 5 — attempt-based estimator (`:9049–9054`, increment `:9080`)

`ctx.scripts.attempted` replaces `uniquesSeen` in the ratio numerator: increment **before rung
1 spawns** (after the drain stage, §1.3), once per distinct `dedupeKey` (tracked in
`ctx.scriptAttemptedKeys` bool table — 31k entries is fine; no eviction, keys are short strings),
or once per keyless capture (no set possible; conservative — inflates the ratio toward 1, which
shrinks `allocMs`, which the 1,000 ms floor absorbs). Ratio formula/clamps unchanged
(`captures > 16`, clamp `[0.02, 1]`), numerator now `attempted`. A failure streak no longer
collapses the ratio toward 0.02 and inflates the cap to 3 s per script (A1 §4 estimator-collapse
regime) — during distress the estimate stays honest and the floor/ladder govern. `uniquesSeen`
(success-only, `:9080`) is kept verbatim for back-compat reporting; nothing reads it for policy
after B1.

### 1.8 Knob 6 — post-enumeration budget rescale + hard-cap raise (`:7935–7946`, `:10885`, `:10357`)

Raise `SI_HARD_TIME_BUDGET_MS 1800000 → 3600000` (loader `:7936`) and the host mirrors
(`SI_TIME_BUDGET_HARD_MS`, `SI_TIMEOUT_MAX_MS 1860000 → 3660000`, `src/tools.ts:4465,4470`); the
derived bridge timeout becomes `clamp(effectiveBudget + 30000, 60000, 3660000)` (§2.3).

Rescale locus: **after enumeration completes** (`ctx.records` set, `:10357`), before serialize
begins (`:10360`) — the first point `expectedScripts` is exact (`:10326`). Frozen formula:

```lua
ctx.timeBudgetRequestedMs = ctx.timeBudgetMs           -- as clamped at :10885
if ctx.budgetAuto and (ctx.expectedScripts or 0) > 0 then
  local estUniques = math.ceil(ctx.expectedScripts * 0.68)   -- A1: U/expected ≈ 31k/45.8k
  local scaledMs = estUniques * 250                          -- 250ms/unique target (see below)
  if scaledMs > ctx.timeBudgetMs then
    ctx.timeBudgetMs = math.min(scaledMs, SI_HARD_TIME_BUDGET_MS)
    ctx.scripts.budgetRescaled = true
  end
end
ctx.drainBudgetRemainingMs = math.min(120000, math.floor(0.2 * ctx.timeBudgetMs))  -- §1.1
```

`budgetAuto` is true when the payload carried **no** `timeBudgetMs` **or** exactly the 600,000
default sentinel. The sentinel rule is deliberate: the pre-B1 host always forwards 600,000
(`src/tools.ts:4527` default), and loader/host ship separately (loader is pasted by hand), so a
new-loader/old-host pairing must still rescale. Consequence, documented in the tool description:
explicitly passing `timeBudgetMs:600000` at place scale is indistinguishable from omitting it and
also rescales; to pin a hard small budget pass any other value (e.g. 599999). Any explicit
non-sentinel budget is honored verbatim — **rescale never overrides an explicit user budget**,
only shrinks the default's dishonesty (600 s ≈ 19 ms/unique at A1 scale, A1 §6.6). 250 ms/unique
target rationale: A1 sensitivity (§5) needs 1,550 s at E[T]=50 ms, U=31k before overhead; the
target covers E[T]=50 ms for U ≤ ~51k uniques and E[T]=25 ms for U ≤ ~102k, clamped at the new
3,600 s hard cap (supports E[T] ≲ 116 ms at U=31k; §2.3 table). `capsEffective.timeBudgetMs`
(`:10839`) reports the *effective* budget; `timeBudgetRequestedMs` the requested one;
`scripts.budgetRescaled` says whether they differ by policy. `siCheckDeadline` (`:9871`) needs
no change — it compares against the mutated `ctx.timeBudgetMs`.

### 1.9 Knob 7 — template-key demotion (`:8978–8991`, verify `:9019`, order `:8933` before `:9009`)

Frozen choice: A1 option **(b) for place roots, (a-lite) elsewhere** — one rule, no flag:

- `templateSeen[key]` counts stage entries per export. The template stage is **eligible** only
  when a meta+cached entry exists, the key is not unsafe, **and** (`ctx.isPlace == false`
  **or** `templateSeen[key] >= 2`). Place-root singletons (99.97% measured) skip the stage
  entirely: `templateSkippedDemoted` +1, no fetch, no race. `ctx.isPlace` exists (`:10983–10995`).
- **Length-only verify abolished:** a hit now requires `meta.bcHash ~= nil and candBcHash ~= nil
  and candBcHash == meta.bcHash` (`bcLen` equality may additionally be checked, never instead).
  The `:9019` pass (`candBcLen == meta.bcLen and (either hash nil)`) is deleted. Store side
  (`:9118–9121`): template meta is stored **only when a hash was proven** (`ctx.cryptHashWorks`
  and `bcHash` non-nil, or `capturedBc` hashed this capture); length-only metas are no longer
  written, so old length-only entries cannot be hit by new code within an export (caches are
  per-export `ctx` tables — no cross-version poisoning).
- Hash-key stage stays **first** (pipeline §1.3): the hash key is the only key the negative
  cache and embed dedupe can use, and slot-1 retention (§1.2) makes its bytecode fetch do
  double duty. Template-first was considered and rejected for B1: it would need the hash key
  anyway on every template miss at place scale, i.e. both races sometimes.

Expected salvage remains small (≤1,601 instances by A1's basename bound) — this knob's value is
removing a 250 ms-capped fetch per singleton and deleting a correctness soft spot, not dedupe.

### 1.10 Knob (A2) — embed path actually fires (`:10941` inert flag)

Per A2 §5, verbatim-frozen: `ctx.bytecodeMode` (`:10941`) is **unchanged** (raw-bytecode-as-Source
only when there is no decompiler at all). The embed path is a separate branch taken at final
failure (§1.3) and on negative hits (§1.4) when **all** hold: `ctx.saveBytecode` (`:10901`) true,
raced bytecode obtainable (reuse `capturedBc`, else key-pool race 250 ms, skipped at key pool
≥ 4 → `bytecodeSkippedOrphanGate`), encoder proven (`ctx.bcB64Fn` probe-once `"hi"→"aGk="`,
A2 §4, stored on `ctx` — no new top-level local), and `remainingMs > 0`. Format is exactly A2 §2's
`roblox-mcp-bc-b64/v1` block (76-char lines, header-injection sanitize of
reason/class/path — the §2.3 fix lands here for **all** placeholders, embedded or not: strip
`\r`/`\n`, `]]` → `] ]` at `siScriptPlaceholder :8842`). Counters per A2 §7. Default stays
**OFF** (`saveBytecodeIfNoDecompile` → `ctx.saveBytecode` only on explicit `true`, `:10901`
unchanged; host default `false` at `src/tools.ts:4537` unchanged). `server_only` / `noscripts`
never embed.

Interactions/order summary (the knobs are not independent): isolation (§1.2) precedes drain-wait
(§1.1) — drain only ever waits on the decompile pool; cache stages precede the gate so a closed
gate cannot deny hits; estimator increment (§1.7) sits after the gate so gate-skipped instances
don't pollute it; negative-store (§1.4) happens only after the ladder (§2) is exhausted, and its
hits short-circuit before template/budget/gate; rescale (§1.8) runs before the first capture, so
drain budget and `allocMs` both see the effective budget; template demotion (§1.9) runs after
the hash stages and before budget, as today.

## 2. Retry sweep and adaptive timeouts

### 2.1 What "retry sweep" means here (and what it cannot mean)

Captures happen inline during column serialization (`readColumnValue :10384–10388` →
`siCaptureScript`): Source values are streamed into the column as captured, so a placeholder
already emitted **cannot be rewritten** without buffering a whole column in the client (the
19.5 MB Source column problem, fidelity2 §6). A post-column sweep that rewrites emitted
placeholders is therefore **rejected for B1** — it is a serializer architecture change, not a
capture fix. The frozen retry design recovers the same instances two other ways:

1. **Intra-capture ladder (the sweep proper):** a timeout is not yet a placeholder. Within one
   `siCaptureScript` call: rung 1 times out → capture bytecode once → drain-wait → rung 2 on the
   captured bytecode → rung 3 if the caller cap allows. Only when every rung is exhausted (or
   the budget/gate stops the ladder) is a placeholder emitted. "Retried after drain with fresh
   budget" = rung 2/3 run after a successful drain-wait, each gated on `remainingMs > cap_rung`
   (§2.2) — fresh *rung* budget, never fresh *export* budget: the clock is the clock.
2. **Cross-clone sweep:** orphan-gate-skipped instances (§1.1) write **no** negative entry, so
   the next clone of that unique re-enters the pipeline fresh — by then the orphans have usually
   drained (that is how the A1 window recovered at bucket 42, now without burning the
   intervening clones as instant placeholders... they still placeholder individually if the
   gate stays closed past the drain bounds, but with the distinct reason and full cache service).

### 2.2 Ladder, capture-once ordering, and the bytecode-overload breaker

Caps (all derived from §1.6's `callerCap = perScriptTimeoutMs`, default 3,000):

| Rung | Argument | Cap | Runs when |
|---|---|---|---|
| 1 | `decompileFn(inst)` (today's proven shape, `:9075`) | `cap1` (§1.6; 1,000 ms at place scale, 2,000 if class-L known) | always (budget/gate permitting) |
| 2 | `decompileFn(capturedBc)` if captured, else `decompileFn(inst)` | `cap2 = callerCap <= 1000 and 0 or min(3000, callerCap)` | rung 1 **timed out**, `remainingMs > cap2`, drain-wait succeeds |
| 3 | same argument choice as rung 2 | `cap3 = callerCap > 3000 and min(callerCap, 10000) or 0` | rung 2 timed out, `remainingMs > cap3`, drain-wait succeeds |

**Capture-once ordering:** on rung-1 timeout, bytecode is captured **exactly once per unique**:
reuse `capturedBc` if the key race fetched it (§1.2); else one raced `getscriptbytecode` on the
key pool (250 ms cap, skipped at pool ≥ 4 → `bytecodeFetchTimeouts` / skip counter). The bytes
live in the capture-local for rungs 2–3 and the embed path, then are dropped. Retries therefore
never re-read the script (no second `getscriptbytecode`, no second `getscripthash` — the
dedupe key is already fixed). Rung-2/3 argument choice: `bc` when captured, else `inst`.

**Bytecode-overload honesty:** the loader proves `decompile` *exists* (scan/`resolveName`), and
today only ever calls it with an Instance (`:9075`; handler `:4732` same shape). That
`decompile(bytecodeString)` is accepted is per-executor variance — A2's live probe confirmed
`getscriptbytecode` speed/shape, not this overload. Frozen handling (no guessing, bounded cost):

- A rung-2/3 race that **finishes quickly (<50 ms) with a throw or error-string** while in
  bytecode-mode increments `bytecodeRetryUnsupported`. At **3** such finishes in one export,
  `ctx.bcRetryUnsupported = true`: all later rung-2/3 attempts for that export use
  `decompileFn(inst)`. Worst-case waste: 3 fast failed races per export, then instance-mode
  forever. (A quick finish cannot be a genuine slow decompile; a *timeout* in bytecode-mode
  proves nothing about the overload and does not trip the breaker.)
- A rung-2 success in bytecode-mode increments `bytecodeRetrySuccess` — the first export on an
  executor thereby *proves* the overload for that session's reporting, without any new probe.

**Finished-with-error rule (all rungs):** a race that finishes (throw, non-string, or
`siLooksLikeDecompileError :8820`) is final failure `decompile_failed` — no further rungs. Errors
are treated as deterministic (A1 measured exactly 7, all thrown/HTTP-class); retrying them would
re-burn cap for nothing. Timeouts are the only retried class.

Size classes affect only `cap1` (§1.6: >64 KiB known bytecode ⇒ 2,000 ms floor). Unknown size
(no `capturedBc` pre-race) is class-unknown = standard caps; the ladder absorbs it.

### 2.3 Wall-time formula, user-option interaction, B3 defaults

```
wall ≈ enumeration + other columns
     + Σ_finished durations            (≈ U × E[T], successes return on completion)
     + Σ_failedUniques (cap1+cap2+cap3 actually spent)     ← pathological tail, once per unique (neg-cache)
     + key races + bytecode fetches/encodes + drainWaitMsTotal (≤120 s, §1.1)
hard stop: effectiveBudgetMs (default 600 s; auto-rescaled §1.8, hard cap 3,600 s)
```

A1 sensitivity reproduced with the raised cap (decompile work only, `U × E[T]` before key races
and non-script columns):

| E[T] | U=19,873 | U=31,000 | U=36,533 | Fits in |
|---|---:|---:|---:|---|
| 10 ms | 199 s | 310 s | 365 s | 600 s (old default) |
| 25 ms | 497 s | 775 s | 913 s | auto-rescaled budget |
| 50 ms | 993 s | 1,550 s | 1,827 s | old 1,800 s cap barely (U=31k); auto-rescale target 31,158 est. × 250 ms = 7,790 s ⇒ clamps to **3,600 s** |
| 100 ms | 1,987 s | 3,100 s | 3,653 s | only the raised 3,600 s cap (U=31k) |
| 200 ms | 3,975 s | 6,200 s | 7,307 s | nothing — histogram (§1.6) exists to learn we are not here |

Pathological-tail pricing with the ladder (per failed unique, worst case, callerCap=3,000 ⇒
rungs 1,000+3,000): 500 hung uniques ≈ **2,000 s** of rung burn — the budget checks
(`remainingMs > cap_rung`) stop the ladder from spending past the effective budget, turning the
tail into `…_alloc_exceeded` skips instead of an overrun. That is the honest bound: the budget
is a ceiling on spend, the ladder is a ceiling per unique, and neither fabricates success.

User-option interaction (frozen):

- `timeBudgetMs` (top-level, `src/tools.ts:4527`): omitted or exactly 600,000 ⇒ auto sentinel
  (§1.8 rescale); any other explicit value is a hard ceiling honored verbatim (clamped
  `[1, 3,600,000]`). Explicit `timeoutMs` (bridge wait, `:4570–4576`) is honored as today —
  callers pinning a small budget should also pin `timeoutMs`, or the derived value
  (`clamp(effective + 30 s, 60 s, 3,660 s)`) applies. When `timeBudgetMs` is omitted the host
  derives the bridge timeout from the **new hard cap** (3,660 s), because the host cannot know
  `expectedScripts` pre-dispatch; when explicit, derived = `clamp(timeBudgetMs + 30,000, 60,000,
  3,660,000)`. Loader-reported effective budget wins in `capsEffective`/record via the existing
  `loaderCapsEffective` merge (`:4580–4586`).
- `scripts.perScriptTimeoutMs` (default 3,000, `src/tools.ts:4538/4561–4563`, loader clamp
  `:10891–10893` unchanged): the ladder ceiling per §2.2. It no longer gets silently replaced by
  `allocMs` in either direction (§1.6). Values >3,000 unlock rung 3 (≤10 s); values ≤1,000
  collapse the ladder to rung 1 only. 0 disables attempts (preserved degenerate edge).

**B3 full-place run — recommended dispatch (frozen):**

```json
{ "root": "game", "format": "binary", "engine": "builtin",
  "timeBudgetMs": "<omit — auto sentinel; effective ≈3,600 s at A1 scale>",
  "scripts": { "mode": "decompile-or-placeholder", "perScriptTimeoutMs": 3000,
               "saveBytecodeIfNoDecompile": true },
  "timeoutMs": "<omit — derived 3,660 s>", "confirm": true }
```

`saveBytecodeIfNoDecompile:true` is B3-run-specific (A2's general default OFF stands): B3 is the
forensic run that must prove 100% bytecode coverage of failures (§4.3). Expected wall is
data-driven (histogram), not budget-driven — the budget is a ceiling the races return under.

### 2.4 The <1% guarantee shape (and the hang-forever case)

After B1, placeholder instances decompose exactly (and measurably, from §1.5 counters):

```
plainPlaceholders = F×CF_failed           (uniques failing all rungs × their clone factor; neg-cache bounds attempts, not texts)
                  + orphan_gate_skips      (drain bounds exhausted)
                  + alloc/budget skips     (user budget ran out)
dataLoss          = plainPlaceholders whose text carries NO embedded bytecode
```

- **<1% plain placeholders** (≤458 of 45,819) holds iff
  `F×CF + orphan_gate + alloc/budget ≤ 458` — with CF≈1.3, ≈350 genuinely-undecompilable uniques
  is the budget. This is a *conditional* guarantee with every term counted; no budget policy
  reaches 1% if more uniques genuinely hang (A1 §5). B1's job is to make the terms small and
  visible, B3's to measure them.
- **Hang-forever decompile:** the race still times out per rung (Luau threads cannot be
  cancelled; the orphan drains whenever Frost returns, possibly never). The unique ends as
  `decompile_timeout_race` — distinct from budget/gate — and, with embed on, **its bytecode is
  still stored** (captured before rung 2, §2.2): placeholder-*text* but zero data loss. If the
  bytecode fetch itself hangs/fails: plain placeholder, same reason, `bytecodeFetchTimeouts`
  counted. The export always completes: every wait in §1–§2 is clock-bounded and drain budget
  is finite, so a hang-forever executor degrades to counted placeholders, never a stall —
  except the pre-existing un-raced `bytecodeMode` fetch (`:9133`, `decompileFn==nil` only),
  which B1 explicitly does not touch (A2 §4/Bugs carry it forward).
- Residual uncacheable class: keyless failed uniques (`negativeSkippedNoKey`) re-attempt per
  clone. Bounded by ladder+budget per clone — visible in `attemptsTotal` vs `attempted` gap,
  accepted for B1 (hash-less executors are the degenerate case; `getscripthash` or
  bytecode+`crypt.hash` covers the measured population).

## 3. Host recovery — extraction surface (DECISION: new tool, host-only)

**Decision: one NEW server-side tool `saveinstance_bytecode_extract`.** It parses
`roblox-mcp-bc-b64/v1` embedded placeholders out of `.rbxl` artifacts, verifies each payload
(length + md5, A2 §8 rules 4–5), and writes verified bytecode sidecars — entirely host-side, no
client, no loader job. Re-decompile-on-demand is **rejected for B2** (§3.5); extending
`saveinstance_retrieve` or `script_decompile` is **rejected** (§3.5). Tool count **139 → 140**
is flagged here and pinned in §3.4.

### 3.1 Parser locus and dual-mode walk

New module **`src/host/saveinstanceBytecode.ts`** (pure host TS). It reuses — by exporting, not
copying — the retrieve machinery in `src/host/saveinstanceRetrieve.ts`:

- `SequentialChunkReader` (`:620`, streaming exact-size reads — artifacts to 1 GiB are never
  buffered whole; peak memory = largest chunk, the 19.5 MB Source column);
- `parseChunkHeader` (`:684–694`, `bodyLen = compLen!==0 ? compLen : uncompLen`);
- `checkArtifactComplete` (`:575`, R5 END-trailer rule, reused so `allowPartial` semantics match
  retrieve exactly);
- `lz4BlockDecode` + `hasZstdMagic` from `src/host/lz4Block.ts` (already imported by retrieve
  at `:40`).

B2 makes the two unexported helpers exported (visibility-only diff in `saveinstanceRetrieve.ts`;
zero behavior change). The test-only walker `parseSpecBinary` (`test/saveinstance-tools.test.ts
:242`) stays **independent** (fidelity2 §7 discipline) — production code never imports tests.

Walk, per chunk (dual-mode, fidelity2 §1/§7 rules verbatim): `compLen==0` ⇒ body is chunk data;
`compLen!=0` ⇒ if body starts `28 b5 2f fd` count `unsupportedZstdChunks` and skip the chunk's
payload (its Sources are unrecoverable host-side; walk continues — chunk boundaries are known
from headers), else `lz4BlockDecode(body, uncompLen)` (test-local decoder in the fixture, §4.3,
is the cross-check; production uses `lz4Block.ts`). `END` asserted uncompressed and final
(complete artifacts). This handles both inputs identically: plain loader v1 files and
LZ4-retrieved files (`saveinstance_retrieve {compression:"lz4"}` output, incl.
`passthrough_precompressed` foreign files where per-chunk headers still describe bodies).

Minimal binary parse needed (new code, ~250 lines in the new module; spec facts as in the test
walker): 32 B header → per-class `INST` (classId, name, service, u32 referent array — delta
decode) → `PROP` columns; only **type `0x01` (String) columns named `Source`** on script classes
(ModuleScript/LocalScript) are read value-by-value (`u32le len + bytes`, count from INST refs);
other PROP types are bounds-skipped. `PRNT` (version byte + child/parent referent arrays) builds
the parent map; instance paths are reconstructed by walking parents (depth cap 64, cycle =
parse error) from Name columns + class service roots, giving `game.…` paths matching the
placeholder's embedded `path=` line (cross-checked when both present; mismatch counted
`pathMismatch`, header path wins for the manifest). XML artifacts: typed
`unsupported_format` in v1 (binary only — frozen; XML Source values are base64'd text nodes and
are a later extension point, §5 wishes).

### 3.2 Placeholder parse (A2 §8 contract, frozen as-is)

Operate on the decoded Source string. Detect line `bytecode-format: roblox-mcp-bc-b64/v1`
(other `/vN` ⇒ `unsupportedVersion` count, treat as plain). Parse `bytecode-hash-alg:` (only
`md5` in v1), `bytecode-hash:` (`b:<hex>`), `bytecode-len:`; body = lines after `bytecode-data:`
to the exact `]]` line, whitespace-stripped, strict standard-alphabet base64 validation.
Verify: decoded length == `bytecode-len` **and** md5(decoded) == hash hex; any failure ⇒
`verifyFailed` + path recorded, **bytes never emitted** (A2 §8.4 — no partial `.luac`, ever).
Plain placeholders (no marker, incl. every pre-B1 artifact) count `plainPlaceholders` and are
otherwise untouched. The `.rbxl` is never rewritten.

### 3.3 Tool schema and result (frozen)

```
saveinstance_bytecode_extract {
  exportId?: string        // ^[A-Za-z0-9_-]{1,80}$ (same validation as retrieve :5922)
  sourcePath?: string      // absolute explicit path (same handling as retrieve :5927-5934)
  storedPath?: string      // path inside the exports VFS (retrieve output), mutually exclusive
                           // with sourcePath; exportId resolves via the record/locate path
                           // shared with retrieve (§4 B2.2 factoring) when neither given
  pathFilter?: string      // substring filter on reconstructed/header path
  bytecodeHash?: string    // exact "b:<hex>" filter
  maxBytes?: number        // default 268435456, hard 1073741824 (retrieve parity)
  maxExtractions?: number  // hard stop on verified uniques (default 100000) — runaway guard
  allowPartial?: boolean   // default false; mirrors retrieve R5 (else io/incomplete_artifact)
  writeSidecars?: boolean  // default true — write exports/bytecode/<stem>/ from the VFS
  returnBytes?: "none"|"inline"  // default "none"; "inline" only if total verified bytes
                           // <= 8 MiB else typed too_large (prevents a 52 MB tool result)
}
```

**Exactly one** of `exportId` / `sourcePath` / `storedPath` must resolve a file (same
correlation honesty as retrieve: `correlation:"exportId"|"explicit-path"|"stored-path"` in the
result; no mtime-window guessing in B2 v1 — pass a path). Output sidecars, one per **unique
verified bytecode hash** (clones share the sidecar; the manifest lists every instance):

```
exports/bytecode/<artifactStem>/<sanitized-path>-<md5[:12]>.luac
```

(sanitize `\/:*?"<>|` and control chars → `_`, cap 180 chars, md5 suffix kills collisions;
first-instance path names the file). Result (additive, mirrors retrieve's typed-failure shape):

```
{ ok, correlation, sourcePath|storedPath, size, sha256 (over SOURCE bytes under storedPath
  semantics as retrieve), complete,
  summary: { sourcesScanned, placeholdersSeen, plainPlaceholders, embeddedFound,
             extracted, uniqueBytecode, duplicateInstances, unsupportedVersion,
             verifyFailed[], unsupportedZstdChunks, pathMismatch },
  entries: [{ path, className, instanceRef, reason, bytecodeHash, bytecodeLen,
              bytecodeSha256, sidecarPath? }],          // capped display: first 1000 entries
  bytes?: [{ path, bytecodeBase64 }] }                  // only returnBytes:"inline"
```

`entries` is truncated at 1,000 with `entriesTruncated:true` (11k uniques at A1 scale must not
become a multi-MB tool result); the full manifest is the sidecar directory listing + summary.
Injectable DI like retrieve's (`deps.retrieveSaveinstance`, `src/tools.ts:245`): new
`deps.extractSaveinstanceBytecode?: (input, opts) => Promise<...>` defaulting to the new module,
so tests fake it exactly as retrieve tests do.

### 3.4 Registration, gate, dynamic-listing pins (the +1, itemized)

`TOOL_REQUIREMENTS` sketch (src/probe/requirements.ts — one entry, §B2.3):

```ts
saveinstance_bytecode_extract: { tool: "saveinstance_bytecode_extract", kind: "server-side" },
```

`kind:"server-side"` is the whole gate story: `evaluateTool` returns enabled for server-side
unconditionally (`requirements.ts:594–596`) — **no capabilities, no probes, no platform gate, no
client needed**; it works offline on a retrieved file with no client connected (the normal
recovery case). `tierForTool` fills `tier:"mutating"` once the name is added to `MUTATING_TOOLS`
beside `saveinstance_retrieve` (`src/security/confirmation.ts:64` — sidecar writes mutate the
VFS; the artifact itself is never modified). No `REQUIRED` entry in `src/tools.ts` (that table
is for client-gated tools; server-side tools like `saveinstance_retrieve` have none — parity
with `:423`).

Pin deltas (B2 must update all of these in the same commit or the drift guard fails by design):

| Pin | Before | After |
|---|---|---|
| Registered tools (`handlers.size`, `PINNED_TOOLS`) | 139 | **140** |
| Startup-listed win32 (dynamic on) | 76 | **77** (server-side ⇒ always listed) |
| Startup-gated (hidden pre-connect) | 63 | 63 (unchanged) |
| `test/tool-count-drift.test.ts` | derives from sets | auto-green once `PINNED_TOOLS` updated |
| `test/smoke.test.ts` (`PINNED_TOOLS`, `:365/:372–377` counts) | 139 / 76 | 140 / 77 |
| `test/auto-tools.test.ts:165,272,283`; `test/discover-wiring.test.ts:306`; `test/features.test.ts:147,175`; `test/tools-wiring.test.ts:371,376,563,731,2061` (`139`/`76` literals) | 139/76 | 140/77 |
| `requirements.ts:143` count comment | `= 139 total` | `= 140 total` (+ `saveinstance_bytecode_extract`) |
| Contract parity (`test/contract-args.test.ts:327`) | registered == requirements | holds only with the new entry |

### 3.5 Rejected alternatives (recorded so B2 does not re-litigate)

- **Extend `script_decompile` with `bytecodeBase64`** (re-decompile on demand via attached
  client): rejected for B2. (i) The overload `decompile(bytecode)` is unproven per executor
  (§2.2 breaker exists precisely because of this); a host tool whose happy path depends on it
  would fail differently per executor. (ii) `script_decompile`'s gate is
  `[[decompile, getscriptbytecode]]` any-of (`requirements.ts:214–218`, `REQUIRED :986`) — a
  bytecode-input mode needs `decompile` specifically plus a base64-decode path in Luau (new
  loader surface + new pins) while extraction needs neither; one tool cannot express
  "offline for extract, client-gated for redecompile" in the single-kind registry without
  lying in one mode. (iii) Extracted `.luac` bytes are the durable artifact: any external
  decompiler (or a future, separately-proven in-client mode) consumes them. If a future cell
  proves the overload on the target executor, it can add a loader job then — as its own design.
- **Extend `saveinstance_retrieve` with an extract option:** rejected. Retrieve's contract is
  copy+correlate (its result is size/sha256 over stored bytes); extraction is a different
  operation with partial-failure semantics (per-entry verify) that must not fail or mutate a
  successful copy, and its manifest/sidecars dwarf retrieve's result shape.
- **Host-only extraction without a tool** (library-only): rejected — recovery must be callable
  by MCP clients; an unexposed module helps nobody.

### 3.6 Protocol impact: **none**

No loader change, no new job kind, no payload field, no handshake change. `BRIDGE_PROTOCOL_VERSION`
stays `"14"` (`src/bridge.ts:217`), `PROTOCOL_VERSION` stays `"14"` (`roblox/loader.lua:1189`) —
the bump-together rule (AGENTS.md rule 3) is not triggered because nothing on the wire changes:
the tool reads a file the host already owns. (B1 likewise changes only loader-internal capture
behavior and host-side dispatch caps within the existing `saveinstance_export` payload — no
protocol bump in B1 either; stated here so neither cell bumps by accident.)

## 4. Implementation checklists, test plan, B3 acceptance

### 4.1 B1 — loader capture fixes + embed (order matters; each step keeps the tree green)

1. **`roblox/loader.lua` capture core** (`siCaptureScript :8881–9143` only; no new top-level
   locals — everything inside the closure or on `ctx`):
   a. `raceSpawn(fn, timeoutMs, pool)` + split pools + `pruneOrphans(pool)` (§1.2); peaks recorded.
   b. `drainWait(pool)` with the §1.1 bounds; episode tracking on `ctx`.
   c. Pipeline reorder (§1.3): key stage never skipped by decompile orphans; cache stages before
      gate; budget checks emit split reasons (§1.5); estimator after gate (§1.7).
   d. Negative cache table + hit/store (§1.4), incl. bounded eviction and refetch-embed on hits.
   e. Ladder + capture-once + overload breaker (§2.2); finished-with-error = final.
   f. Template demotion + mandatory-hash verify + store-only-when-proven (§1.9).
   g. `capturedBc` retention through key race (§1.2) — wire into d/e/f and embed.
   h. Duration sampling (finished races) + censored count (§1.6); percentile computation at
      envelope build (`:10843` area, before `scripts = ctx.scripts` is read).
   i. Embed branch per §1.10/A2 §4–§5 (encoder probe-once on `ctx.bcB64Fn` in `siNewCtx` beside
      `cryptHashWorks :10953`; pure-Luau fallback closure with deadline+yieldSlice; header
      sanitize at `:8842`).
2. **`roblox/loader.lua` ctx/budget** (`siNewCtx :10871–10970`, constants `:7935–7940`):
   counter/table inits beside `:10911–10919` (all §1.5 fields, both pools, negative table,
   attempted-keys set, drain state, caps as `ctx` fields); hard cap raise (§1.8); post-enumeration
   rescale at `:10357–10360`; `timeBudgetRequestedMs` + `budgetRescaled` reporting
   (`capsEffective :10836`, `scripts` envelope).
3. **`src/tools.ts` export dispatch** (`:4464–4470`, `:4527`, `:4566–4576`, `:4479` description):
   hard-cap/derived-timeout constants 3,600,000/3,660,000; derived timeout per §2.3 (omitted
   `timeBudgetMs` ⇒ 3,660,000); description text updated (auto-sentinel rule, ladder caps,
   split reasons). **No new user options** (`SI_SCRIPTS_ARG_KEYS :4476` unchanged — tuning is
   loader-side constants, deliberately not schema surface).
4. **Static pins** (`test/saveinstance-loader.test.ts`): invert `:623`
   (`pruneOrphans() >= 4` "orphan cap gates" → drain-wait pins: `drainWait`, pool names, no
   bare `placeholder("decompile_timeout")` at the gate); replace `:301` exact-reason pin with
   the four split literals; `:201` hard-cap pin → 3600000; add pins: floor `1000`, negative
   table init, `attempted` increment-before-race, mandatory-hash template condition (absence of
   the length-only disjunct), embed format marker `roblox-mcp-bc-b64/v1`,
   `ctx.bcB64Fn` on-`ctx` (no new top-level local — covered by existing local-count statics).
5. **Host tests** (`test/saveinstance-tools.test.ts`, `test/tools-wiring.test.ts:909`,
   `test/livebug-tools-functional.test.ts:779`): caps clamp at 3,600,000; omitted-budget derived
   timeout = 3,660,000; explicit-budget derived unchanged in shape; envelope counters pass
   through untouched (fake-bridge canned result with split reasons + histogram).

### 4.2 B2 — host extraction (after B1's embed format is pinned by fixture)

1. **`src/host/saveinstanceBytecode.ts`** (new): dual-mode streaming walker (§3.1), placeholder
   parser/verifier (§3.2), manifest builder. Exports `extractSaveinstanceBytecode(input, opts)`
   + pure `parseEmbeddedBytecode(source: string)` (unit-testable without files).
2. **`src/host/saveinstanceRetrieve.ts`**: export `SequentialChunkReader` + `parseChunkHeader`
   (visibility-only). Factor the retrieve correlation block (`src/tools.ts:5966–6022` shape:
   exportId → record/locate, explicit-path) into a shared helper both handlers call — no copy-
   paste of the locate logic; `storedPath` resolves inside the exports VFS directly.
3. **`src/tools.ts`**: DI field beside `retrieveSaveinstance` (`:245`); `regTool(
   "saveinstance_bytecode_extract", …)` after `saveinstance_retrieve` (`:5909` area) with the
   §3.3 frozen schema; strict unknown-key rejection like retrieve; sidecar writes via the same
   `exportsVfs` (`:1278`).
4. **`src/probe/requirements.ts`**: §3.4 entry + count comment (139→140).
5. **`src/security/confirmation.ts`**: name added to `MUTATING_TOOLS` (once, near `:64`).
6. **Pin sweep** (§3.4 table): `grep -rn "139\|, 76\|= 76" test/ src/` then update every
   literal; `npm run typecheck && npm test`.
7. **Docs**: `docs/reference.md` + `docs/GUIDE.md` tool entries; README tool count if present
   (implementer greps `139` repo-wide outside `dist/`).

### 4.3 Test plan (fixtures are synthetic and offline unless marked live)

1. **Hung-decompiler fixture (B1, offline half).** No Luau interpreter exists in this repo and
   the loader capture path is monolithic — the fixture is therefore two-layered, honestly:
   (a) *static pins* (§4.1.4) assert the gate can no longer bare-placeholder (drain-wait exists,
   split reasons exist, cache stages precede the gate check in source order);
   (b) *host fake-bridge* (`test/saveinstance-tools.test.ts` pattern): canned loader envelope
   simulating the A1 window's *repaired* shape — `attempted`, `attemptsByRung`, 
   `timeoutsByReason{orphan_gate: n>0, race: m}`, `drainWaitMsTotal>0`, histogram present —
   asserting host passthrough + caps logic. The **behavioral** half (real drain-wait, no
   100%-bucket window) is B3-live (§4.4): column-order walker over the exported `.rbxl`
   asserting no 1%-bucket is 100% plain-placeholder while `dedupHits+negativeHits > 0` — the
   exact A1 §2 measurement, rerun as an acceptance check. Claiming more offline coverage than
   this would test a TS mirror of Lua logic, which proves nothing about the loader.
2. **Embed/extract round-trip fixture (B1+B2, offline).** Known bytecode bytes (deterministic
   4 KiB pattern incl. `0x00–0xFF` runs — base64 must survive all-XOR content; plus the A2 §6
   `0e03…`-prefixed shape as a second case). Test builds a synthetic RBXL with the existing
   builder pattern (`buildSpecFixture`, `:102`) whose Source column holds an A2-v1 embedded
   placeholder generated by an **independent TS reference encoder in the test** (never the
   Luau encoder — fidelity2 §7 discipline), then asserts `extractSaveinstanceBytecode` returns
   **byte-identical** bytes, correct md5/len, one sidecar for two clone instances
   (`duplicateInstances:1`), and the manifest fields. Corrupt cases: flipped base64 char ⇒
   `verifyFailed`, no sidecar; truncated body ⇒ `verifyFailed`; `/v2` marker ⇒
   `unsupportedVersion`, plain treatment; no marker ⇒ `plainPlaceholders`.
3. **Dual-mode fixture.** The same synthetic file stored (a) uncompressed and (b) LZ4-retrieved
   (chunk bodies from the committed python-lz4 golden pattern, `test/saveinstance-tools.test.ts
   :935–956` precedent — production extractor must decode via `lz4Block.ts`, fixture bodies
   must not be produced by it): extraction results deep-equal across modes. Plus a ZSTD-magic
   chunk case ⇒ `unsupportedZstdChunks`, other chunks still extracted, no throw.
4. **Tool/pin tests.** Registration/gate: tool present with no client connected (server-side),
   140/77/63 pin updates (§3.4), unknown-arg rejection, `returnBytes:"inline"` over-cap ⇒
   `too_large` typed failure, `allowPartial:false` on truncated file ⇒ `io/incomplete_artifact`.

### 4.4 B3 acceptance (live full-place run; coordinator-owned Studio/client)

Prereqs: B1+B2 merged, §4.3 green, dispatch per §2.3 (embed ON for this run). One `game` root
export (poll progress; never re-dispatch on shim timeout — fidelity2 B3 lesson), dual retrieve
(`none` + `lz4`), then `saveinstance_bytecode_extract` over the stored file. Targets (anchored
to A1's 105,032,274 B / 36.37% baseline):

| Measure | Target | Source |
|---|---|---|
| Plain placeholders (no embedded bc) | **<1%** of script instances (≤458/45,819-class) | §2.4 decomposition, all terms counted |
| Bytecode coverage of failures | **100%** of `decompile_timeout_*` + `decompile_failed` instances carry verified embedded bytecode (or `server_only`, which is not a failure) | §1.10 + §3.2 verify |
| Window check | No 1%-column bucket at 100% plain-placeholder (A1 §2 rerun) | drain-wait live proof |
| Wall time | Reported vs §2.3 formula with measured histogram; must complete within effective budget (3,600 s) | E[T] finally measured |
| Size | Uncompressed reported vs 105,032,274 B; LZ4-retrieved ≤ ~16% of uncompressed class (fidelity2 §2 ratio) incl. embedded slice (~+9–27 MB post-LZ4 at A1 failure scale per A2 §3.2 — report actual) | A2 §3.2, fidelity2 §2 |
| Counter sanity | `attempted ≈ U` (27k–36.5k range), `orphanSkipped` small vs 16,653 baseline, `drainWaitMsTotal ≤ 120,000`, histogram p50/p95/p99 present, `negativeHits` ≈ failed-clone instances | §1.5 envelope |
| Studio | Embedded-blob file opens with no repair prompt (coordinator check, A2 §9.2 gate for any future default flip) | — |

Failure of the <1% row with 100% coverage still passes the *losslessness* goal and fails only
the rate goal — record both numbers separately (§2.4); do not conflate them in the B3 report.

## Bugs found

- **`saveBytecodeIfNoDecompile` inert with a decompiler present** (`loader.lua:10941`, carried
  from A2): B1 §1.10 specifies the embed path against this gap; until B1 lands, the flag still
  does nothing when `decompileFn` exists.
- **Orphan gate denies even cache hits** (`:8935` before `:8961`, `:9068–9071`): the A1 window
  mechanism; fixed by ordering + pools (§1.2–1.3), but note the template stage has the same
  shape (`:8993` skip is harmless only because template hit is an optimization).
- **Alloc floor overrides caller caps both directions** (`:9066`): §1.6 abolishes the silent
  raise of sub-200 ms caps and the silent replacement of 3,000 ms at scale.
- **`expectedScripts` known-good but unused for budgeting until too late** (`:10326` vs clamp
  `:10885`): §1.8 rescale is the fix; until then the 600 s default silently budgets 19 ms/unique
  at place scale.
- **Production has no RBXL Source walker** (only the test-local `parseSpecBinary`): B2's parser
  is genuinely new code, not a reuse of a host path — §3.1 scopes it honestly (streaming reader
  and chunk headers *are* reusable from retrieve).

## Did not work well

- The hung-decompiler fixture cannot fully run offline (§4.3.1): there is no Luau execution in
  CI, so the strongest offline evidence is static pins + host passthrough, with the behavioral
  proof deferred to B3-live. A mirror-implementation test would have been theater.
- `decompile(bytecode)` acceptance is unproven on the target executor, so §2.2 carries a
  circuit breaker instead of a clean "retry from bytecode" story — correct, but it means B3
  must report `bytecodeRetrySuccess`/`bytecodeRetryUnsupported` to learn which world we are in.
- A1's censored duration tail means §2.3's rescale target (250 ms/unique) and §4.4's wall-time
  row remain estimates until one instrumented export lands; the design sizes ceilings, not
  predictions.
- The 600,000 sentinel rule (§1.8) is a deliberate wart: an explicit 600 s budget at place scale
  rescales. Documented loudly rather than hidden, but a cleaner fix needs host/loader payload
  negotiation beyond B1's "no new options" freeze.

## Wishes

- A checked-in synthetic RBXL fixture with known script-capture outcomes (A1's wish, still
  open) — §4.3.2's builder pattern is the seed; grow it into the shared fixture B1/B2/B3 all use.
- The dual-mode walker committed under `scripts/` (fidelity2 wish) so B3's §4.4 window check is
  one command, not Temp archaeology.
- A read-only probe wave on an `_Index` tail script measuring `getscriptbytecode` +
  `decompile(inst)` vs `decompile(bytecode)` durations (A2 §9.4 wish) to retire the §2.2 breaker
  with data and size the 250 ms fetch cap from measurement.
- XML artifact extraction (`unsupported_format` today) once binary extraction is proven —
  same parser core, XML Source-node walk as a second front-end.
- If embedded size ever blocks adoption at place scale, revisit A2's sidecar option (b) with
  §4.4's measured numbers as the baseline to beat.




