# Bytecode root cause — why full-place si-14717766-727375 has 36% placeholders (offline audit)

- **Cell:** `roblox-mcp-8bybl8-mxvujgbr4v1` · **Epic:** `roblox-mcp-8bybl8-mxvujgav1ab` · **Coordinator:** RedMountain
- **Subject:** `si-14717766-727375.rbxl`, **105,032,274 B**, measured offline by a scratch Node walker in Temp
  (read-only over the source file; no live client contact; no verbatim game source quoted — metrics,
  reason/class aggregates, and service-path prefixes only).
- **Parse self-validation:** 32 B header (312 classes / 150,392 instances), 3,950 chunks walked
  (1 SSTR / 312 INST / 3,635 PROP / 1 PRNT / 1 END, 0 compressed chunks), PRNT pairs = 150,392, `END`
  at EOF. The walker's timeout count (16,653) **exactly matches** the task's stated count, which
  cross-validates the parser.

## Verdict (one paragraph)

The 16,653 `decompile_timeout` placeholders are **not** 16,653 slow scripts. They are one contiguous
15.5k-instance window (plus a 1.2k tail window) in `ModuleScript` column order during which a global
gate was closed: four abandoned decompile races became orphans (`roblox/loader.lua:8912`–`8930`), and
at `pruneOrphans() >= 4` the capture path skips the hash-key race (`:8935`), skips template verify
(`:8993`), and placeholder-skips the decompile itself (`:9068`–`9071`) — for *every* subsequent
instance, including clones whose source is already cached and scripts that decompile in tens of ms.
The gate reopens when the orphan threads eventually finish, which is why buckets 43–96 of the column
are ~0% placeholder and 12,706 *new* distinct sources decompile after the window. Monotonic budget
exhaustion (`:9055`) cannot explain a mid-column recovery (proof in §2); the orphan cap can. Two
amplifiers make it total: failures are never negatively cached (only successes are stored, `:9110`–
`:9122`), so a slow unique is re-attempted per clone until the cap closes; and the Player-designed
template key is a 99.97%-singleton at place scale (measured §3), leaving hash dedupe as the only clone
saver — the very mechanism the orphan cap disables. The medium `game.Players` root (139 uniques,
594 dedup hits, 0%) never enters any of these regimes: its fair-share allocation exceeds the 3,000 ms
per-script cap, so every unique gets a full 3 s race (§4).

## 1. Measured corpus (45,819 script sources)

| Measure | Value |
|---|---|
| Script instances | 45,819 of 150,392 total (30.5%): ModuleScript 44,838 · LocalScript 936 · Script 45 |
| Real / placeholder | 29,159 (63.65%) / 16,660 (36.37%) |
| Placeholder reasons | `decompile_timeout` **16,653** (ModuleScript 16,650, LocalScript 3) · `decompile_failed` 7 (ModuleScript) · `server_only` 0 |
| Placeholder rate by class | ModuleScript **37.15%** · LocalScript 0.32% · Script 0% (45/45 real) |
| Distinct real Source hashes (SHA-256 of Source bytes) | **19,873** (ModuleScript 19,691 · LocalScript 153 · Script 29; no cross-class collisions) |
| Real clone factor | 29,159 / 19,873 = **1.467** (9,286 real instances are hash-clones of an earlier distinct source, assuming each distinct was decompiled once) |
| Distinct placeholder texts | 16,660 / 16,660 — every placeholder embeds its instance path (`loader.lua:8842`), so texts are unique by construction and carry no grouping signal |
| Distinct real lengths | min 160 B · median 756 B · p90 6,473 B · p95 10,829 B · max 690,482 B · 62.2 MB total over distinct texts |

### Failed-unique estimate (the placeholders' clone factor)

Placeholder instances cannot be hashed back to uniques (no bytecode survives in the artifact), so the
failed-unique count F is bounded and estimated, not measured:

| Proxy | Groups | Instances/group |
|---|---|---|
| reason+class+basename (`"b:"` proxy) | 7,272 | 16,660 / 7,272 = **2.291** (max group 230; 1,076 multi-instance groups cover 10,464 instances) |
| Loader template key simulated exactly (`:8978`–`8991`, ≤8 ancestors, stop at Player/root) | 16,660 ph-bearing of 45,805 total groups | 1.000 — the key is a singleton for 99.97% of all 45,819 instances |
| Global real clone factor applied to placeholders | F ≈ 16,660 / 1.467 ≈ **11,357** → U ≈ 31,230 total uniques | — |
| Subtree-weighted (block subtrees' own real clone factors 1.12–1.30) | F ≈ 12k–13k → U ≈ 32k–33k | — |
| Upper bound | F = 16,660 → U = 36,533 | — |

Working estimate for §5: **U ≈ 31k distinct sources** (range 27k–36.5k), of which 19,873 are measured
real. The basename proxy over-groups (1,529 basename groups contain >1 distinct real hash, covering
8,886 placeholder instances), so 7,272 is a floor-shaped proxy, not a lower bound.

### Where the placeholders live (reconstructed-path denominators)

| Top-3 prefix (service-qualified) | Total | Placeholder | Rate | Distinct real | Real clone factor |
|---|---|---|---|---|---|
| `CorePackages.Workspace.Packages` | 35,380 | 14,040 | 39.7% | 13,417 | 1.591 |
| └ `…Packages._Index` (depth-4) | 14,163 | 13,824 | **97.6%** | 260 | 1.304 |
| └ `…Packages._Workspace` (depth-4) | 20,600 | 15 | 0.07% | 12,886 | 1.599 |
| `CorePackages.Packages._Index` | 4,770 | 1,452 | 30.4% | 2,965 | 1.119 |
| `CoreGui.RobloxGui.Modules` | 2,069 | 10 | 0.48% | 2,007 | 1.026 |
| `Players.<player>.PlayerScripts` | 646 | 1 | 0.15% | 80 | 8.063 |
| `ReplicatedStorage.Packages._Index` | 215 | 215 | 100% | 0 | — |
| `ReplicatedStorage.Packages.Chroma` / `.Vendor` / `Observers.Lobby` | 188 / 84 / 71 | all | 100% | 0 | — |

93.0% of all placeholders sit under `game.CorePackages`, 6.9% under `game.ReplicatedStorage`; the
single `_Index` depth-4 branch above accounts for 13,824. This is a *subtree* failure, not a
place-wide uniform timeout rate.

## 2. Temporal structure — the discriminating evidence

`ModuleScript` sources are captured in INST ref order (= enumeration DFS order). Placeholder rate by
1%-bucket of that order (448–449 instances/bucket):

- Buckets 0–6 (orders 0–3,137): ≤5% (healthy).
- Bucket 7 (3,138–3,586): 25.6% — transition.
- **Buckets 8–41 (orders 3,587–18,830): 100% placeholder, zero exceptions.** Dominant subtree flips
  from `CorePackages.Packages._Index` to `CorePackages.Workspace.Packages` mid-window — i.e. the
  window is defined by *capture time*, not by subtree membership.
- Bucket 42: 25.2% — recovery boundary.
- Buckets 43–96: ~0% (15 placeholders in 24 buckets).
- Bucket 97: 57.2%; **buckets 98–99 (orders 43,941–44,837): 100%** — a second, tail window of
  1,154 placeholders across `ReplicatedStorage` subtrees.

Cumulative distinct real hashes by order bound: 3,110 at order 3,586 → 3,110 at 5,120 → 3,353 at
19,282 → **16,059 at 39,882**. Two conclusions:

1. **Budget exhaustion is ruled out as the mid-window cause.** `remainingMs <= 0` (`:9055`) is
   monotonic — once closed it never reopens for a *new* decompile. But ≥12,706 hashes first decompiled
   after order 19,282 (pre-window distinct total was only 3,110, so they cannot be cache hits) prove
   real decompile races ran again. Only a stateful, resettable gate fits — the orphan cap.
2. **Independent per-script timeouts are ruled out.** At an effective ≥200 ms race cap (`:9066`) with
   typical Frost decompiles in tens of ms (`:9033`), independent failures scatter; they do not produce
   15,232 consecutive failures with zero successes. A closed gate that skips even the cache lookup
   (`:8935` — no `dedupeKey`, therefore no hit at `:8961`–`8967`) produces exactly this signature.

The tail window (buckets 98–99) is consistent with a second orphan poisoning *or* genuine
`remainingMs <= 0` exhaustion at column end; the artifact cannot distinguish them because all three
paths emit the identical reason string `decompile_timeout` (`:9057`, `:9070`, `:9127`) — see §6.3.

What opened the first window is inferential (no per-capture timestamps exist in an RBXL): the
`_Index` package trees at orders ~3,400+ contain the large vendored modules (real distinct lengths
reach 690 KB; p95 is 10.8 KB of *output* text). Scripts whose decompile exceeds the operative 200 ms
cap (`:9066`, §4) each strand one orphan; four in flight close the gate. Luau threads cannot be
cancelled (`:8912` comment), so the gate stays closed until Frost's abandoned decompiles return —
however long that is — while the column burns through ~15k instances as instant placeholders. The
recovery at bucket 42 is the orphans draining.

## 3. Dedupe at place scale — measured key quality

Simulating each candidate capture key over all 45,819 sources (group → instances, distinct real hashes):

| Key | Groups | Multi-hash ("unsafe") groups | Ph instances in singleton groups | Ph in single-hash multi-instance groups |
|---|---|---|---|---|
| Loader template key (`:8978`) | 45,805 | 0 | 16,658 | 2 |
| basename | 23,320 | 1,529 (8,886 ph) | 5,494 | 1,601 |
| last-2 segments | 33,464 | 701 (5,427 ph) | 10,357 | 623 |
| last-3 segments | 45,478 | 43 (11 ph) | 16,454 | 125 |

- **Template dedupe contributes ≈0 at place scale.** `siTemplateKeyFor` walks up ≤8 ancestors and
  stops only at a `Player` or the export root (`:8981`–`8985`). That stop is what makes per-player
  clones collide (by design, comment `:8969`–`8977`) — and it never fires for place-rooted trees,
  where `_Index/<package>@<version>/…` ancestor names differ per copy. 45,805 groups for 45,819
  instances is the measurement.
- **Hash dedupe is the only working clone saver** (9,286 clone instances served among successes),
  and it is fragile: the key race runs *before* the template check on every capture (`:8933` vs
  `:9009`), is skipped entirely when orphans ≥ 4 (`:8935`), and when `getscripthash` is absent falls
  back to `getscriptbytecode` + `crypt.hash` per instance (`:8944`–`8949`) — a full bytecode fetch
  raced at 250 ms, whose timeout also strands an orphan in the same shared pool (`:8925`–`8928`).
- **No negative caching.** `siStoreCache` is called only on success (`:9110`–`9122`). A unique that
  times out is re-attempted from scratch for every clone until the orphan cap closes the gate — the
  cap, not the cache, is what eventually stops the re-burn.

Salvage ceiling if keys were fixed alone: basename+verify could in principle serve the 1,601
placeholder instances sitting in single-hash multi-instance basename groups; last-2, 623. That is
secondary — the window in §2 loses instances to the closed gate, not to key misses.

## 4. Budget math — why medium is 0% and full-place is 200 ms

Loader inputs (`:7935`–`7940`, clamps `:10885`, `:10891`–`10893`): `timeBudgetMs` default 600,000,
hard cap 1,800,000; `perScriptTimeoutMs` default 3,000, clamp 0..30,000. `expectedScripts` is counted
exactly during enumeration (`:10326`; measured 45,819).

Per-capture allocation (`:9041`–`9066`):

```
remainingMs       = timeBudgetMs - elapsed
remainingScripts  = expectedScripts - scripts.total + 1
ratio             = uniquesSeen / captures        (captures > 16; clamp [0.02, 1]; else 1)
remainingUniques  = max(1, floor(remainingScripts * ratio))
allocMs           = floor(remainingMs / remainingUniques)
budgetTimeoutMs   = perScriptTimeoutMs            (3,000 default)
                    if allocMs < budgetTimeoutMs: budgetTimeoutMs = max(200, allocMs)
```

- **Medium root** (`game.Players`, uniquesSeen=139, dedupHits=594 ⇒ captures ≈ 733, ratio ≈ 0.19):
  `allocMs ≈ 600,000 / 139 ≈ 4,317 > 3,000`, so the cap never binds below the full 3,000 ms race.
  Worst-case wall = 139 × 3 s = 417 s < 600 s budget. Any decompile finishing under 3 s succeeds;
  observed 0% is the expected outcome, and it bounds p95 only at <3,000 ms (weak; the loader's own
  comment puts typical Frost decompiles at tens of ms, `:9033`).
- **Full place** (45,819 scripts, U ≈ 31k estimated): fair-share per instance ≈ 13 ms, per
  estimated-unique ≈ 19–30 ms — both far below the 200 ms floor, so **`budgetTimeoutMs` is the
  200 ms floor for essentially every attempt**. Every unique needing >200 ms times out and strands
  an orphan. The 19,873 measured successes prove ≥64% of estimated uniques finish within 200 ms
  (health-phase cap) — i.e. the duration distribution is censored at 200 ms: median ≪ 200 ms, but
  p95/p99 are *unmeasurable from this artifact* because everything above the cap became a
  placeholder or was never attempted.
- **Estimator collapse regime:** `uniquesSeen` increments only on successful decompiles (`:9080`),
  while `captures` counts every attempt. During a failure streak the ratio falls toward the 0.02
  floor, `remainingUniques` is underestimated up to ~20×, `allocMs` inflates, and the effective cap
  rises back toward 3,000 ms — slow scripts then burn up to 3 s each, draining `remainingMs` and
  stranding orphans faster. The estimator conflates "distinct attempted" with "distinct succeeded"
  and makes the failure regime more expensive, not less.

Race caps, all paths (`raceSpawn`, `:8912`–`8931`; Luau cannot cancel the child):

| Race | Cap | Timeout consequence |
|---|---|---|
| Hash key (`getscripthash`, else bytecode+md5), `:8934`–`8955` | min(250, perScriptTimeoutMs) | orphan++; `dedupeKey` stays nil → cache miss (not a placeholder by itself) |
| Template verify `siFetchBcIdentity`, `:8992`–`9008` | 250 ms hardcoded; skipped if orphans ≥ 4 | orphan++ on timeout; template miss |
| Decompile, `:9074`–`9076` | `budgetTimeoutMs` ∈ [200, 3,000] at defaults (§4) | orphan++; `reason=decompile_timeout` (`:9127`) |
| Budget exhausted, `:9055`–`9057` | — (no spawn) | `decompile_timeout` (indistinguishable) |
| Orphan cap ≥ 4, `:9068`–`9071` | — (no spawn; also blocks the two rows above) | `decompile_timeout` (indistinguishable) |

Exception/hang classes (pcall coverage): `raceSpawn` wraps `fn` in `pcall` (`:8917`), so a
*throwing* `decompileFn` finishes the race and lands in `decompile_failed` (`:9129`–`9130`) — exactly
the 7 observed. Error-*string* returns from Frost are caught by `siLooksLikeDecompileError`
(`:8820`–`8836`) into the same bucket. Inner pcalls wrap `getscripthash` (`:8938`), bytecode
(`:8944`, `:8995`), and `crypt.hash` (`:8946`–`8949`, `:8999`): errors there degrade to "no key /
no verify", never to a placeholder directly. Hangs are the placeholder class: any raced call that
does not return within its cap strands a thread. One un-raced hang class exists but is inactive here:
the `bytecodeMode` fallback calls `getscriptbytecode` synchronously (`:9133`) and would stall the
column outright — it only runs when `decompileFn` is nil. Template verify has a correctness soft
spot worth noting: the length-only pass (`candBcLen == meta.bcLen` with either hash nil, `:9019`)
reuses source on bytecode *length* alone when `crypt.hash` is unproven — measured harmless here
(0 multi-hash template groups) only because the template key almost never fires.

Caller-knob trap: raising `perScriptTimeoutMs` alone does **nothing** at place scale, because
`:9066` replaces it with `max(200, allocMs)` whenever `allocMs` is smaller — which is always, at
45,819 scripts. (Inverted edge: a caller cap below 200 ms is *raised* to the floor by the same line.)

## 5. Quantified model — what <1% placeholders requires at this scale

Placeholders ≤1% ⇒ ≤458 of 45,819 instances. Decomposition of the current 16,660:

```
placeholders ≈ (genuinely >cap uniques × clone factor)   [unmeasurable offline; censored]
             + cascade victims (gate closed, never attempted)   ≈ 15.5k window + 1.2k tail, minus overlap
             + re-attempts of failed uniques (no negative cache)  [absorbed into the two rows above]
```

Budget alone cannot fix the cascade rows; the gate must be fixed (§6.1) and failures cached (§6.2).
After those fixes, placeholders collapse to the first row, and the budget question becomes a plain
wall-time sum over U ≈ 31,000 uniques (range 27k–36.5k). The decompile race returns on completion,
so `perScriptTimeoutMs`/floor only price the *tail*: cost ≈ Σ durations + (#pathological uniques × cap).

Sensitivity — decompile wall time `U × E[T]` before key races, enumeration, and non-script columns
(measured key work is additional: one 250 ms-capped key race per instance, 45,819 instances):

| E[T] per unique | U=19,873 (measured real only) | U=31,000 (estimate) | U=36,533 (upper) | Supported by |
|---|---|---|---|---|
| 10 ms | 199 s | 310 s | 365 s | default 600 s budget |
| 25 ms | 497 s | 775 s | 913 s | neither (needs >600 s) |
| 50 ms | 993 s | 1,550 s | 1,827 s | hard cap 1,800 s, barely (U=31k) |
| 100 ms | 1,987 s | 3,100 s | 3,653 s | **nothing current** (hard cap 1,800 s) |
| 200 ms | 3,975 s | 6,200 s | 7,307 s | nothing current |

Which row is real is censored (§4): successes prove most uniques finish <200 ms, but E[T] including
the tail is unobservable from the artifact. The one hard bound: this export *completed* (END chunk,
all 312 classes) under its — unrecorded in the artifact — budget, with 19,873 uniques decompiled;
if it ran the loader defaults (600 s / 3,000 ms, the dispatch fidelity-live used), then successful
decompile work plus all other columns fit in 600 s, putting a rough ceiling on the *successful*
subset's mean. B1 must not guess this row; it must measure it (§6.3 counters) — but the budget
*architecture* fix (scale budget from the enumerated `expectedScripts`, raise the 1,800 s hard cap)
is needed under every row except E[T] ≤ ~19 ms at U=31k.

Alloc-floor sensitivity (with negative caching, pathological uniques pay the cap once):

| Effective cap/floor | Uniques in (200 ms, cap] that newly succeed | Extra wall if 500 pathological uniques |
|---|---|---|
| 200 ms (current) | — | 100 s |
| 1,000 ms | all uniques with duration ≤1 s (unknown share; p95 output is 10.8 KB) | 500 s |
| 3,000 ms (perScript, unenforced at scale today) | all ≤3 s | 1,500 s |

Policy that reaches <1% **iff** genuinely-undecompilable uniques × clone factor ≤ 458 instances
(≈350 uniques at cf 1.3): gate fixed (§6.1) + negative cache (§6.2) + floor raised to ≥1,000 ms
(§6.4) + budget rescaled after enumeration to `U_est × 250 ms` clamped to a raised hard cap
(§6.6). If the genuinely-stuck unique count is larger, no budget policy reaches 1% — the remaining
lever is returning those scripts' *failure* faster (executor-side decompile timeout), which is
outside the loader. That count is currently unmeasurable; §6.3 makes it measurable in one export.

## 6. Exactly which loader knobs B1 must change

1. **Orphan-cap gate (`:8935`, `:8993`, `:9068`–`9071`) — primary fix.** When `pruneOrphans() >= 4`,
   do not placeholder-skip outright. Drain-wait with `yieldSlice` until orphans < 4 (bounded per
   capture), and in all cases run the hash-key lookup *before* any orphan skip so cached clones
   still hit. This single change addresses the ~15.5k-instance window. Consider separate orphan
   budgets for key races vs decompile races (they share one pool today, `:8926`).
2. **Negative cache (`:9086`–`9122`).** Store failures by `dedupeKey`/template key with their reason;
   on a later clone of a failed unique, regenerate the per-instance placeholder (`:8838`) with no
   race. Bounds every pathological unique to one capped attempt regardless of clone factor.
3. **Split the timeout reason (`:9057` budget vs `:9070` orphan-cap vs `:9127` race-timeout).**
   Distinct reason strings (the artifact embeds the reason, so this is free) plus matching counters
   in the `scripts` envelope (`:10911`): attempted, raceTimeout, orphanSkipped, budgetSkipped.
   Without this, the next audit again has to infer the gate from column order.
4. **Alloc floor (`:9066`).** Raise `max(200, allocMs)` to ≥1,000 ms, and never let the result exceed
   a caller-set `perScriptTimeoutMs` below the floor. At place scale the floor *is* the policy; the
   fair-share term is noise (13–30 ms).
5. **Ratio estimator (`:9049`–`9054`, increment `:9080`).** Count attempted uniques (success +
   timeout + failed) in the numerator — increment before the race, not after success — so a failure
   streak cannot collapse the ratio and inflate the cap to 3 s per script.
6. **Budget scaling (`:7936`, `:7942`–`7946`, `:10885`).** `timeBudgetMs` is clamped at context
   creation, before enumeration knows the scale (`expectedScripts` fills at `:10326`). After
   enumeration, rescale: `timeBudgetMs = clamp(expectedScripts × ratioEst × perUniqueTarget, 600000,
   newHardCap)` and raise the hard cap above 1,800 s (U≈31k needs 1,550 s at E[T]=50 ms before any
   overhead). Default-dispatch `timeBudgetMs:600000` is silently a 19 ms/unique budget at this scale.
7. **Template key (`:8978`–`8991`, verify `:9019`, order `:8933` before `:9009`).** Measured
   99.97% singleton — either (a) shorten the key to stop at container segments (`_Index`, `Packages`)
   with *mandatory* bytecode-hash verify (drop the length-only pass), or (b) skip the template
   attempt entirely for place roots and save a 250 ms race per instance. Expected salvage either way
   is small (≤1,601 instances by the basename bound, §3); do not let this displace items 1–2.
8. **Key-race cost (`:8934`–`8955`).** Every capture currently pays a spawned key race before any
   cache can hit. With `getscripthash` present this is presumably cheap; the bytecode+`crypt.hash`
   fallback fetches full bytecode per instance and can itself strand orphans. Prefer template-first
   when a template entry exists, and exclude key-race timeouts from the decompile orphan cap.

Explicitly *not* sufficient alone: raising caller `perScriptTimeoutMs` (overridden by `:9066` at this
scale, §4), raising `timeBudgetMs` alone (gate still closes the window), or raising the orphan cap
alone (more concurrent 200 ms+ abandoned decompiles, same placeholders later).

## 7. Honest unverified

- si-14717766's dispatch options and result envelope (elapsed, `timeBudgetMs` actually used,
  `uniquesSeen`/`dedupHits`/`templateHits`, perScriptTimeoutMs) are **not in the artifact and not in
  the task**; §4–§5 assume loader defaults 600 s / 3,000 ms (also the fidelity-live dispatch values).
  Every formula is stated in loader inputs so the coordinator can re-run the arithmetic if the
  envelope surfaces.
- Orphan lifetimes and the identity/durations of the first stranded decompiles are inferred from
  column-order structure, not observed (RBXL carries no timestamps). The budget-exhaustion
  exclusion for the mid window *is* proven (§2, cumulative-distinct argument); the orphan-drain
  mechanism is the only loader-consistent explanation for a resettable gate.
- Failed-unique count F and the decompile duration tail (p95/p99) are censored by the 200 ms cap and
  the closed gate; §5 gives ranges and the exact conditions, not point claims.
- No live client was contacted; nothing here proves current Frost decompile durations on any specific
  script. `decompile_failed`=7 and Script-class 45/45 real are as-measured in this artifact.

## Bugs found

- **Orphan cap placeholders even cache-servable clones** (`:8935` + `:9068`–`9071`): measured as a
  15,232-instance 100%-placeholder window with a proven mid-column recovery (§2). This is the dominant
  term in the 36%.
- **All three timeout paths share one reason string** (`:9057`/`:9070`/`:9127`): budget exhaustion,
  orphan-cap skip, and genuine race timeout are indistinguishable in the artifact and in the
  `scripts.placeholders` counter, making this failure class unobservable without column-order forensics.
- **No negative cache** (`:9110`–`9122` store successes only): a slow unique is re-raced per clone;
  combined with the shared orphan pool this manufactures the very orphans that close the gate.
- **Success-only ratio estimator** (`:9049`–`9054` over `:9080`): failure streaks collapse the ratio
  toward 0.02 and *raise* the per-script cap toward 3,000 ms, maximizing burn during distress.
- **Alloc floor overrides caller cap in both directions** (`:9066`): at scale it silently replaces a
  3,000 ms caller timeout with 200 ms; below 200 ms it silently *raises* a caller's smaller cap.
- **Template key is a near-perfect singleton at place scale** (measured 45,805/45,819 groups) while
  still costing a 250 ms-capped bytecode fetch per candidate (`:8992`–`9008`), and its length-only
  verify pass (`:9019`) would reuse source on bytecode length alone if `crypt.hash` were unproven.

## Did not work well

- The artifact cannot distinguish the three timeout paths (§6.3), so the tail window's cause
  (orphan poisoning vs true budget exhaustion) had to be left as a disjunction; a one-export
  instrumented re-run would have settled it directly.
- Failed-unique estimation rests on clone-factor proxies because placeholders embed a per-instance
  path and failed scripts leave no bytecode/hash in the file; F is a range (11k–16.7k), and every
  downstream budget number inherits that range.
- Decompile durations are censored at the operative 200 ms cap, so p95/p99 and E[T] — the exact
  inputs a budget formula wants — are the two things this artifact fundamentally cannot yield.
- This export's result envelope (elapsed, counters) was not available to the audit; assuming loader
  defaults is reasonable but is an assumption, flagged in §7 wherever it matters.

## Wishes

- Split timeout reasons + attempted/timeout/orphanSkipped/budgetSkipped counters in the scripts
  envelope (§6.3), so the next audit reads the gate directly instead of reconstructing it from buckets.
- A per-capture decompile-duration histogram (p50/p95/p99, count over 200 ms/1 s/3 s) in the export
  result — one export at place scale would fix E[T] and the alloc floor empirically.
- Orphan-pool telemetry: peak concurrent orphans, time spent gate-closed, and instances skipped per
  window, surfaced in progress/result — the §2 window should be a counter, not a discovery.
- A checked-in synthetic RBXL fixture with known script-capture outcomes (success / slow / failed /
  clone-of-failed) so the §6.1–6.2 fixes have a CI-level regression test with a hung fake decompile.
- The live-fidelity harness re-run at full place after B1 lands, asserting placeholder rate, the
  split-reason counters, and that no 100%-bucket window remains in column order.
