# Lossless bytecode storage for decompile failures — design (pick + sizing)

- **Cell:** `roblox-mcp-8bybl8-mxvujgc3afr` · **Epic:** `roblox-mcp-8bybl8-mxvujgav1ab` · **Coordinator:** RedMountain
- **Status:** docs-only design. One bounded read-only live probe (§6); no tracked edits, no loader reload, no exports.
- **Decision (one line):** **(a) embed base64 bytecode inside the existing
  `--[[ saveinstance: source unavailable … ]]` placeholder block comment**, deduped by bytecode
  hash so identical bytecode produces identical body text, gated by the existing
  `scripts.saveBytecodeIfNoDecompile` opt-in (recommended default **OFF** in v1, §5).
- **Inputs:** A1 `bytecode-root-cause.md` (U ≈ 31k uniques, 19,873 distinct real sources,
  ~11.4k failed uniques estimated, 16,660 placeholder instances, template key 99.97% singleton,
  orphan-gate bug); `roblox/loader.lua` capture path (`siScriptPlaceholder :8838–8843`,
  `siCaptureScript :8881–9143`, `ctx.saveBytecode :10901`, `bytecodeMode :10941`);
  `fidelity2-lz4-design.md` (host LZ4 recompressor, ~6× on this class of file, per-chunk fallback).

## 1. Candidates and pick

| | (a) Embed base64 in placeholder comment | (b) Sidecar file (job slices + host merge) | (c) Reference-only (hash + path) |
|---|---|---|---|
| Lossless offline? | **Yes** — bytecode travels inside the single `.rbxl` artifact | Yes *iff* sidecar survives next to the artifact | **No** — only a promise to re-capture live later |
| Artifact self-contained? | **Yes** — retrieve/copy/open needs nothing else | No — two files, mapping, missing-sidecar degradation | Yes but empty of payload |
| Studio safety | Block comment is valid Luau; base64 alphabet (`A–Z a–z 0–9 + / =`) contains **no `]`**, so it can never form the `]]` terminator (§2) | Sidecar never enters Studio; but host merge must rewrite the Source column anyway to be useful in Studio | Identical to today's placeholder |
| Size at A1 scale (§3) | ~75 MB uncompressed per-instance; ~9–27 MB post-LZ4 central range | ~38 MB raw once per unique, no +33%, compressible host-side to plausibly ~6–15 MB | ~0 |
| New transport/protocol? | **None** — rides the existing `Source` string column, binary and XML both | New job-slice stream, binary framing over text jobs, host merge/splice into RBXL, path+hash mapping format | None |
| Failure modes | File grows; Studio lags opening huge comments; encoder must exist (§4) | Sidecar lost/renamed/desynced ⇒ placeholder again; path duplicates across clones; hash-key choice becomes load-bearing | Client closed, place updated, bytecode format/version drifted, server-only scripts ⇒ permanent loss |
| Loader cost | One raced `getscriptbytecode` + encode per failed *unique* (hash-deduped); encoder fn on `ctx` table (§4) | Loader must stream slices out-of-band during capture — the fragile client thread pays again, plus a merge protocol | Zero |

**Pick: (a).** The deciding factors are self-containment and zero new transport: the artifact a
user already copies around (and A3 already walks) carries the payload, extraction is a string
parse of a property the host already decodes, and there is no second file to lose, desync, or
merge. (b) is smaller on paper but buys that with a new wire/file format, a merge step that
must splice bytes into the Source column (the very thing (a) gets for free), and a silent-loss
mode when the sidecar is missing — at which point it degrades to (c). (c) fails the "lossless"
requirement outright: it preserves nothing offline (§3.3 quantifies the loss). (b) is documented
here only as the fallback if (a)'s size turns out unacceptable at place scale after the LZ4
retrieve default lands.

## 2. Format (v1) and Studio safety

Current placeholder (`loader.lua:8842`):

```lua
return "--[[\n  saveinstance: source unavailable (reason=" .. reason .. ")\n  class=" .. className .. " path=" .. path .. "\n]]"
```

v1 embedded form — header lines added, body appended, terminator unchanged:

```
--[[
  saveinstance: source unavailable (reason=decompile_timeout)
  class=ModuleScript path=game.ReplicatedStorage.Packages._Index.foo.Bar
  bytecode-format: roblox-mcp-bc-b64/v1
  bytecode-hash-alg: md5
  bytecode-hash: b:9f2c…
  bytecode-len: 12620
  bytecode-data:
<base64 lines, exactly 76 chars except the last>
]]
```

Studio-safety argument, point by point:

1. **Block-comment validity.** The whole `Source` value is one `--[[ … ]]` comment — exactly
   today's placeholder behaviour. The script compiles as an empty (comment-only) chunk in
   Studio, identical semantics to a plain placeholder. No executable surface is added.
2. **Terminator safety.** Standard base64 emits only `A–Z a–z 0–9 + / =` plus the line breaks
   we insert. There is **no `]` character anywhere in the body**, therefore no accidental
   `]]` terminator and no early comment end, regardless of bytecode content. Padding `=`
   appears only at the very end of the encoded stream.
3. **Header-line injection (existing bug, must fix with this feature).** `reason`, `className`,
   and `path` are interpolated raw today (`:8842`). An instance name containing `]]` or a
   newline would already break the comment. The embed path MUST sanitize all three (strip
   `\r`/`\n`, replace `]]` with `] ]`) before interpolation. This is a correctness fix to the
   plain placeholder too, not just the embedded form.
4. **Editor behaviour.** 76-char line wrapping keeps Studio's editor/scroller sane; the cost is
   +1.3% bytes. A 6,000-line comment in one script will still make that script's editor tab
   heavy — acceptable, and the same class of cost as decompiled 690 KB real sources A1 measured.
   Scripts (`server_only`) and `noscripts` captures never embed (§5): no bytecode claim is made
   for code the client never loaded.

## 3. Size model

### 3.1 Inputs

- A1: 16,660 placeholder instances; **F ≈ 11,357 failed uniques** (U ≈ 31,230 − 19,873 real;
  subtree-weighted range 12k–13k, hard upper bound 16,660). Clone factor for failed uniques
  ≈ 16,660 / 11,357 ≈ **1.47**.
- Real distinct source sizes (A1): 62.2 MB / 19,873 ≈ **3.13 KB avg** (ModuleScript-only:
  67.9 MB / 19,691 ≈ 3.4 KB per the task brief). Median is only 756 B — the mean is dragged by
  a long tail (p95 10.8 KB, max 690 KB), so totals below are mean-driven and the *count* of
  embedded scripts matters less than the tail.
- Bytecode/source ratio: **not measured** (probe scripts' `Source` reads locked, §6). Scenarios
  use **0.7× / 1.0× / 1.4×** of source size. Central = 1.0×.

### 3.2 Totals (central: bc ≈ source ≈ 3.4 KB, F = 11,357)

| Quantity | Value |
|---|---|
| Raw bytecode, once per unique | 11,357 × 3,400 B ≈ **38.6 MB** |
| Base64 (+33.3%) + 76-char wrap (+1.3%) | ≈ **52 MB** |
| Per-instance embedded (×1.47 clones, header ~150 B/instance) | ≈ **76–78 MB** uncompressed growth in the Source column (vs ~1.7 MB of plain placeholders today) |
| Post-LZ4, source-like compressibility (ratio 0.165 on b64, §3.4) | ≈ **8.6 MB** unique-only; per-instance with clone repetition **~9–13 MB** |
| Post-LZ4, mixed-bytecode guess (0.35) | **~18–27 MB** |
| Post-LZ4, incompressible worst case (fallback ⇒ stored raw) | **~52–78 MB** (no worse than uncompressed) |

Range across bc/source scenarios multiplies the raw figures by 0.7–1.4. Planning number:
**budget for ~20–27 MB post-LZ4 at place scale**, i.e. the embedded-bytecode slice roughly
doubles-to-triples a fidelity2-LZ4 file of this class (~9.5 MB for si-12236693) *when the
opt-in is on*. That is the honest price of losslessness for ~11k uniques, and why §5 recommends
default OFF until LZ4-on-retrieve is the default and Studio-open is gated.

### 3.3 What (c) loses

Reference-only stores ~110 B/instance (hash + path) and loses **100% of the payload**: all
16,660 instances / ~11,357 uniques are unrecoverable from the artifact. Recovery requires the
same place, same client build (bytecode format is versioned per Luau build), script still
present and loadable, and a re-export in which decompile fails again the same way — at which
point one could have captured bytecode in the first place. For any offline consumer this is
indistinguishable from today's placeholders.

### 3.4 LZ4 measurement (Temp sample, this cell)

Method: python-lz4 4.4.5 (already installed), raw block (`store_size=False`), over the largest
PROP chunk of `si-12236693-853320.rbxl` (19,547,120 B ModuleScript Source column) in Temp.

| Sample | Raw B | LZ4 B | Ratio |
|---|---:|---:|---:|
| Source bytes, first 2 MB | 2,000,000 | 298,180 | 0.1491 |
| Base64 of the same 2 MB | 2,666,668 | 439,402 | 0.1648 (0.2197 vs raw source) |
| One 3,400 B source, base64'd | 4,536 | 2,420 | 0.5335 |
| Same base64 ×10 clustered | 45,360 | 2,589 | 0.0571 |
| Random 3,400 B (incompressible bound) | 3,400 | 3,415 | 1.0044 |
| Random 3,400 B base64'd | 4,536 | 4,555 | 1.0042 |

Readings:

- **Base64 costs less after LZ4 than before**: +33% raw becomes ~+47% post-LZ4 vs raw-source
  post-LZ4 (0.2197/0.1491 ≈ 1.47) on text-like data — the 64-symbol alphabet is still
  compressible, just less so than source text.
- **Clone repetition is worth a lot when clones are near each other** in column order
  (×10 clustered: 2,589 B vs 24,200 B for ten independent copies). LZ4's 64 KiB match window
  caps this: clones farther apart than ~64 KiB in the Source column do not match. Per-player
  and per-package clones are often clustered; place-wide duplicates may not be. The 1.1–1.47
  effective clone multiplier in §3.2 brackets this. (My "far" synthetic — one copy, 70 KB of
  filler, then nine copies — still compressed well because the nine-copy run is internally
  within-window; a truly dispersed-every-copy case was not measured, §8.)
- **Incompressible bytecode degrades gracefully**: ratio ~1.0 and fidelity2's per-chunk
  fallback stores raw — embedded bytecode can never make the LZ4 file bigger than the
  uncompressed embed.

### 3.5 Dedupe key cost

- **Hash the bytecode, nothing else.** Reuse the loader's existing machinery: `getscripthash`
  when present (`h:` key), else `crypt.hash(bc, "md5")` (`b:` key) — the exact fallback already
  at `:8943–8951`, gated by the existing probe-once `cryptHashWorks` (`:10953`). When the
  capture already computed `dedupeKey` from this same fetch, reuse it; hash the fetched bc
  only on the embed path, once per failed unique.
- **Template key is explicitly not used.** A1 measured it 99.97% singleton (45,805 groups /
  45,819 instances) — it would dedupe nothing and still cost a fetch per instance. Hash-only
  is the proven-working key at place scale (9,286 clone instances already served by it).
- Caching the encoded text is *optional* (deterministic base64 ⇒ identical bc yields identical
  text even with no cache). Cache key→b64 in a **separate** bounded table, not `ctx.scriptDedupe`:
  that cache is capped at 32 MiB (`:9087`) against ~52 MB of unique b64 — it would thrash and
  also evict real decompiled sources. Eviction here costs only a re-encode, never correctness.
  Negative-cache note (A1 §6.2): a failed unique's clones must take the embed path from the
  hash hit, not re-race decompile — the hash-keyed failure entry *is* the dedupe hit counted
  in §7.

## 4. Encoder and the 200-local budget

- **Primary: scan-gated native base64.** Resolve `crypt.base64encode`, else `base64encode`
  (both already in the loader catalog, `:1595–1621`), in `siNewCtx` next to the existing
  `resolveName` block (`:10937–10950`), stored as a **field on the `ctx` table**
  (`ctx.bcB64Fn`) — no new top-level local, so the main chunk's 200-locals budget
  (`:5229`, `:7920`, `:11606`) is untouched.
- **Probe-once, like `cryptHashWorks`.** On first use, `pcall` the candidate on a known input
  (`"hi"` → `"aGk="`) and validate the output is a string over the standard alphabet with
  correct padding; cache `ctx.bcB64Works`. Presence ≠ correct-standard-alphabet (URL-safe
  variants exist conceptually), so the probe checks the alphabet, not just `typeof`.
  (Live check §6: this executor exposes both names as functions; the known-vector probe was
  *not* run — `typeof` reads only, per the probe bound.)
- **Fallback: pure-Luau encoder** (~30 lines, 3-byte groups, chunk-built string), defined as a
  closure inside `siNewCtx` assigned to the same `ctx` field — locals stay inside that
  function's scope, implementer verifies with the existing static local-count tests. It must
  `yieldSlice` periodically (≈ every 64 KiB) and honour a deadline: on expiry abort to the
  plain placeholder and count it (§7). Pure-Luau throughput is unmeasured here; native is
  expected to be used on real executors (Frost scan shows both names present).
- **Fetch is raced, never synchronous.** `getscriptbytecode` on the embed path goes through
  the existing `raceSpawn` with a 250 ms cap (the `siFetchBcIdentity :8992–9008` pattern),
  and is **skipped entirely when `pruneOrphans() >= 4`** — embedding must not pile new orphans
  onto the gate A1 proved closed the window, nor worsen it. The existing un-raced sync fetch
  in `bytecodeMode` (`:9133`) is called out by A1 as a stall hazard; the embed path must not
  copy it.

## 5. Interplay with `saveBytecodeIfNoDecompile` — recommended default: OFF (v1)

Current state, verified in tree: `ctx.saveBytecode` is read at `:10901`, but
`ctx.bytecodeMode = ctx.saveBytecode and ctx.decompileFn == nil and ctx.bytecodeFn ~= nil`
(`:10941`) — so the flag only does anything when there is **no decompiler at all**, and every
decompile-failure path (`:9127` timeout, `:9130` failed, `:9142` unavailable) returns the plain
placeholder regardless of the flag. The opt-in's name promises behaviour it does not deliver
today (§8, Bugs).

Design:

- **Unchanged:** `bytecodeMode` raw-bytecode-as-Source (`:9132–9136`, binary column via
  `:10679`/`:10737`) stays exactly as-is for the no-decompiler case — existing tests/behaviour
  preserved. The new embed is a *separate* path taken when a decompile attempt lands in
  `decompile_timeout` / `decompile_failed` / `decompile_unavailable` **and**
  `ctx.saveBytecode == true` **and** the raced bytecode fetch succeeds **and** orphans < 4.
  `server_only`, `noscripts`, and budget-exhausted-with-no-time-left captures keep plain
  placeholders (embed is attempted only while `remainingMs > 0`; each embed's elapsed time is
  already charged to the budget by the clock).
- **Default OFF in v1.** Rationale: (i) +~76 MB uncompressed / ~20–27 MB post-LZ4 at place
  scale is a behaviour change existing consumers' size/hash expectations won't expect;
  (ii) Studio editor responsiveness with ~16k multi-KB comments is unverified (§9 gate);
  (iii) fidelity2 LZ4-on-retrieve is not yet the default — flipping this default before that
  lands ships the worst size combination. **Flip path:** default ON only after (a) LZ4
  retrieve default is flipped behind its B3 Studio gate, and (b) a Studio-open check of an
  embedded fixture passes. Until then, callers who need losslessness opt in explicitly —
  which is the correct audience (forensic/archival exports).

## 6. Bounded live probe (read-only)

One `executor_execute` snippet, Frost client online. `pcall(getscriptbytecode, inst)` on
3 ModuleScripts + 2 LocalScripts under `Players.<player>.PlayerScripts`; `typeof` reads only
for `crypt.hash` / `crypt.base64encode` / `crypt.base64decode` / `base64encode` /
`getscriptbytecode` / `getscripthash` / `decompile` (all `function`). No decompile calls, no
hooks, no mutations, no loader reload, no exports. Total elapsed 90 ms.

| Class | Script (PlayerScripts subtree) | bc typeof | bc length | Time | First 16 bytes (hex) |
|---|---|---|---:|---:|---|
| ModuleScript | `PlayerModule` | string | 665 B | 0.05 ms | `0e030d0c7365746d6574617461626c65` |
| ModuleScript | `PlayerModule.CameraModule` | string | 12,620 B | 0.06 ms | `0e0398010d4f6e506c61796572416464` |
| ModuleScript | `PlayerModule.CameraModule.MouseLockController` | string | 5,417 B | 0.03 ms | `0e035b184f6e426f756e644b6579734f` |
| LocalScript | `SetupGameAnalytics` | string | 217 B | 0.02 ms | `0e03070467616d65115265706c696361` |
| LocalScript | `UIAnimations` | string | 1,838 B | 0.03 ms | `0e032905456e7465720445786974044e` |

Notes: `0e03…` prefix and embedded ASCII (`setmetatable`, `OnPlayerAdded`, `Enter`, `Exit`)
confirm real Luau bytecode with text-like string constants — supports the "mixed
compressibility" assumption in §3.2 (structured opcodes + compressible strings), though no
ratio is claimed from 5 core scripts. `inst.Source` read length 0 (locked) on all five, so
**bc/source ratio remains unmeasured**. These are small core scripts fetched synchronously by
direct `pcall` here — the loader path races the fetch (§4) precisely because vendored/large
scripts may not behave like this; times above must not be extrapolated to `_Index` tail sizes.

## 7. Counters (additive, `ctx.scripts` envelope `:10911`)

| Counter | Meaning |
|---|---|
| `bytecodeCaptured` | Distinct uniques (per hash) embedded for the first time |
| `bytecodeBytes` | Σ raw `#bc` over captured uniques |
| `bytecodeInstances` | Instances whose Source is an embedded placeholder (incl. clones) |
| `bytecodeDedupeHits` | Clone instances served by hash hit / b64 cache without re-fetch or re-encode |
| `bytecodeEncodeMs` | Total encoder time (native or pure-Luau), `osClockMs` deltas, chunk-accumulated |
| `bytecodeFetchTimeouts` | Raced fetch timeouts on the embed path |
| `bytecodeEncodeFailures` | Encoder errored/aborted (deadline) ⇒ plain placeholder written |
| `bytecodeSkippedOrphanGate` | Embed skipped because orphans ≥ 4 ⇒ plain placeholder written |

`bytecodeCaptured`/`bytecodeBytes` are per-unique (size accounting); `bytecodeInstances` is
per-instance (artifact accounting); keeping both is what makes §3.2 checkable from one export.
These sit alongside A1 §6.3's split-reason counters (`attempted`, `raceTimeout`,
`orphanSkipped`, `budgetSkipped`) — neither substitutes for the other.

## 8. Extraction contract for A3 (host-side, versioned)

Operate on the decoded `Source` string value (binary column or XML-decoded — identical either
way). Rules, v1:

1. **Detect:** a line matching `^%s*bytecode-format:%s*roblox%-mcp%-bc%-b64/v1%s*$`. Any other
   version (e.g. `/v2`) ⇒ treat as plain placeholder, count `extract_unsupported_version`.
   No marker line ⇒ plain placeholder (backwards-compatible with every existing artifact).
2. **Parse header:** `bytecode-hash-alg:` (`md5` in v1), `bytecode-hash:` (`b:<hex>`),
   `bytecode-len:` (decimal). The `bytecode-data:` line starts the body.
3. **Body:** subsequent lines up to (excluding) the line that is exactly `]]`. Concatenate,
   strip whitespace. Strict standard-alphabet validation; padding only at end.
4. **Verify before trusting:** decoded length == `bytecode-len`, and md5(decoded) ==
   `bytecode-hash` when alg is `md5`. On any failure ⇒ plain placeholder, count
   `extract_verify_failed` with path; **never** emit a partial `.luac`.
5. **Emit:** write verified bytes as `<script path>.luac`-equivalent side output (A3's existing
   blob/file conventions); the `.rbxl` itself is never rewritten by extraction.
6. Reason/class/path lines keep today's exact prefixes so existing placeholder parsers and
   A1-style walkers keep working unread.

## 9. Risks / open gates

1. **Bytecode compressibility is the widest uncertainty** (§3.2 range 9–78 MB). One opt-in
   export at medium root with §7 counters + the fidelity2 walker settles it; do not quote a
   point estimate until then.
2. **Studio-open with ~16k embedded comments** is unverified (editor lag, any Source-size
   soft limits). Gate for flipping the §5 default: Studio opens the embedded fixture with no
   repair prompt.
3. **Pure-Luau encoder throughput** unmeasured. If it is slower than ~100 KB/s on MB-scale
   bytecode, executors without native base64 should get plain placeholders + counter rather
   than a stall — the deadline abort in §4 exists for this.
4. **Hash collision exposure:** md5-keyed dedupe reuses identical text for colliding bytecode.
   Same exposure as the loader's existing `b:` dedupe (A1 §3); a future v2 may carry
   `bytecode-hash-alg: sha256` via `crypt.hash(bc, "sha256")` *if* the §4-style probe proves
   that shape — not assumed in v1.
5. **Orphan interaction:** embed fetches share the orphan pool if raced through `raceSpawn`.
   The orphans<4 skip (§4) bounds this; a separate embed orphan budget is a B1 follow-up, not
   v1 scope.

## Bugs found

- **`saveBytecodeIfNoDecompile` does not do what its name says** (`loader.lua:10941`):
  `bytecodeMode` requires `decompileFn == nil`, so with a decompiler present every failure
  path (`:9127`, `:9130`, `:9142`) returns a plain placeholder and the flag is inert. The
  feature in §5 is specified against this gap, not on top of assumed behaviour.
- **Placeholder header injection** (`loader.lua:8842`): `path`/`class`/`reason` are
  interpolated unsanitized; a name containing `]]` or a newline terminates the block comment
  early. Pre-existing, must be fixed as part of embedding (§2.3).
- **Un-raced synchronous bytecode fetch** in `bytecodeMode` (`:9133`): a hang stalls the
  column outright (also flagged by A1 §4). The embed path must race (§4).
- **`ctx.scriptDedupe` 32 MiB cap vs ~52 MB of unique base64** (`:9087`): storing embedded
  text in the shared cache would evict real decompiled sources. Hence the separate cache (§3.5).
- A1's orphan-gate, single-reason-string, and estimator bugs (`:8935`, `:9057`/`:9070`/`:9127`,
  `:9049–9054`) are inherited context, not re-reported as new findings here.

## Did not work well

- **bc/source ratio unmeasurable from the probe:** `Source` lengths read 0 (locked) on all five
  scripts, so §3 leans on A1 source averages × assumed ratio scenarios. A probe in a place
  where `Source` is readable (own place / Studio-attached client) would collapse the widest
  range in §3.2.
- **LZ4 sample was source-column bytes, not bytecode.** Real bytecode compressibility (opcode
  streams + constants) will differ; §3.2's middle scenario is a labelled guess, and the
  "far clones" synthetic still had nine copies within one 64 KiB window.
- **Probe scripts are small core `PlayerScripts` modules** (≤12.6 KB, ≤0.06 ms synchronous) —
  nothing like the `_Index` vendored tail (up to 690 KB sources) that actually failed in A1.
  Fetch/encode costs at that tail remain unmeasured; the raced+deadline design exists because
  of this gap, not despite it.
- First write of this doc (previous run) was lost to a model-cap death mid-task; rewritten
  fresh from the same measurements. Recorded so the re-arm cost is visible.

## Wishes

- A3 extractor (§8) landed host-side with golden fixtures: one synthetic v1 embedded
  placeholder (known bc → known b64 lines), one plain placeholder, one corrupt-body case —
  so the contract is test-pinned before any loader change.
- One opt-in medium-root export with §7 counters, then the fidelity2 dual-mode walker, to
  replace §3.2's ranges with per-place numbers and settle the §5 default question empirically.
- A Studio-open check (coordinator-owned, as in fidelity2 §8) on an embedded fixture before
  any default flip.
- A future probe wave (read-only, like §6) on an `_Index` subtree script measuring
  `getscriptbytecode` time + length at tail sizes, so the 250 ms race cap and pure-Luau
  deadline in §4 can be sized from data instead of caution.
- If embedded size ever becomes the blocker, revisit (b) sidecar with this doc's §3 numbers as
  the baseline to beat — and with the missing-sidecar degradation specified as "plain
  placeholder + loud counter", never silent.
