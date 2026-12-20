# Script readability audit — decompiler artifacts & beautify locus (fidelity2)

- **Cell:** `roblox-mcp-8bybl8-mxvt6vmvx9z` · **Epic:** `roblox-mcp-8bybl8-mxvt6vl0rty` · **Coordinator:** RedMountain
- **Subject:** `si-12236693-853320.rbxl` — **59,112,285 B**, measured offline by a scratch Node walker in Temp
  (`Octopode` scripts are not shipped; no verbatim game source is quoted here — metrics and paraphrased patterns only).
  No live client contact; no tracked edits besides this report.
- **Parse self-validation:** 32 B header (316 classes / 152,729 instances), 3,990 chunks walked to the `END` chunk,
  **0 anomalies** (all chunks uncompressed per the writer's `siEmitChunk` contract, `roblox/loader.lua:10001`).
  `PROP Source` (type `0x01`, inline length-prefixed strings in INST ref order, `loader.lua:10535`) yielded
  **46,395 sources**: ModuleScript 44,859 · LocalScript 1,478 · Script 58; **24,236,582 B** of source text in total.

## Verdict (one locus, frozen)

**Recommend (c) — do nothing beyond the existing header swap for the stored artifact. No B-wave beautify locus.**

The captured decompiled text is already layout-clean (see metrics: 0 `goto` scripts, 5 trailing-whitespace lines in
360,835, 4 odd-indent lines, header remnants 0). Clean-room beautify buys only −3.13% bytes of indentation
normalisation at perfect token-equivalence, and fixes none of the three dominant readability defects — 89% of sources
are placeholders, 7.6% of identifiers match placeholder-local patterns, and ~9% of numeric literals carry ≥6-digit
fractions. None of those is a layout problem, so no layout locus (loader, host, or StyLua) can address them.
The existing opt-in `script_beautify` tool (`src/tools.ts:2643`, clean-room/StyLua server-side) remains the correct
on-demand, single-script path; B-wave should not wire beautification into capture or retrieve. Reopen criteria are
frozen numerically in §5.

## 1. Corpus shape — the placeholder finding dominates everything

| Measure | Value |
|---|---|
| Sources total / decompiled / placeholder | 46,395 / **5,018 (10.82%)** / **41,377 (89.18%)** |
| Placeholder reasons | `decompile_timeout` **41,376** (ModuleScript 41,372, LocalScript 4) · `decompile_failed` 1 |
| Decompiled by class | ModuleScript 3,486 · LocalScript 1,474 · Script 58 |
| Unique decompiled texts | 3,291 (11,713,419 B) — clones share text 5,018→3,291 |
| SI header present (`-- Decompiled by Roblox-MCP` + attribution line 2) | 5,018/5,018 decompiled; **3,291/3,291 unique** |
| Header remnants (decompiler-attribution lines after our 2-line header, lines 3–5; stray `-- … decompiled by` anywhere) | **0 / 0** |

The task premise "placeholder rate should be 0 now" is **false on this artifact**: 41,372 ModuleScripts timed out.
A placeholder is a 3-line comment block (`saveinstance: source unavailable (reason=…)` shape, `loader.lua:8838`);
beautifying it is a no-op at best. Any readability investment that does not first fix the timeout budget
(per-script race allocation vs ~44k uniques, `loader.lua:8970`) polishes the 10.8% minority.

## 2. Artifact metrics — stratified sample (n=60) and full decompiled corpus

Sample: 35 ModuleScript + 25 LocalScript, systematic stride over unique non-placeholder texts sorted by length
(min 5 / median 57 / max 767 lines; 204,309 B, 6,835 lines). Corpus column: all 3,291 unique decompiled texts
(360,835 lines) — the sample exists only to satisfy the audit spec; corpus numbers supersede it where they differ.
Token-based counts use the shipped lexer (`src/analyze/beautify.ts:89`, strings/comments excluded).

| Artifact | Sample n=60 | Corpus unique decompiled | Reading |
|---|---|---|---|
| `goto` tokens / labels | 0 / 0 | 0 / 1 (0.003 per kloc); **0 scripts contain `goto`** | Decompiler emits structured control flow; nothing to restructure |
| `return` density | 45.8 / kloc | 50.5 / kloc | Natural function density, not clutter |
| Bare `return`-only lines | 1.51% of non-blank | 1,271 lines (0.35%); **0 scripts end with a bare-return line** | No trailing-return boilerplate artifact |
| `end` density / `end`-alone lines | 139.0 / kloc / 17.9% | 99.8 / kloc / 35,880 lines (9.9%) | Inherent Luau block closings; formatters keep them |
| Consecutive `end` adjacencies (`end` immediately followed by `end`-line) | 167 | 5,987 | Nested-closure unwinding — structural, not removable by layout |
| Numeric literals: plain / ≥6-digit fraction / exponent / hex / binary | 582 / 1 / 0 / 0 / 0 (of 583) | 61,327 / **6,125 (9.1%)** / 12 / 0 / 0 (of 67,464) | Long-fraction literals are the one real numeric wart; layout tools preserve literals, and reformatting floats is a semantics risk (see §4) |
| Placeholder-local idents (`l_0`-style, `v12`, `arg3`, `__x` patterns — broad regex, upper bound) | 6.74% of ident tokens | **63,509 / 838,593 = 7.57%** | Includes legitimate `__index`-style names; rename data below is the safer measure |
| Avg line length (weighted) / median per-script p95 | 28.9 chars / 88 | 31.4 chars overall | Healthy |
| Lines >120 chars / >200 chars | 0.38% / 0.01% | **0.28% / 0.04%** | Long lines are rare and mostly string/table payloads |
| Trailing whitespace / tab-indent / odd-space-indent lines | 0 / 0 / 0 | **5 / 19 / 4** lines total | Indentation is already sane — this is the number that kills the beautify case |
| Lexer-error scripts | 0 | 9 / 3,291 (0.27%) | Clean-room passes these through byte-identical (`beautify.ts:306`) |
| Semicolon-final lines | — | 5 | Negligible |

Illustrative patterns (paraphrased, no game code): nested closures unwind as stacked single-`end` lines;
multi-value returns appear as ordinary `return a, b` forms; long literals appear as full-precision decimal
fractions embedded in otherwise short lines. No `<3`-line game snippet is reproduced.

## 3. What the existing beautify path actually does on this corpus

Host check (this machine): `where stylua` → not found (exit 1); `ROBLOX_MCP_STYLUA_PATH` unset.
`resolveStylua()` (`beautify.ts:775`) therefore returns `null`, `beautifyLuau` falls back to the clean-room
re-indenter with warning `stylua-binary-absent` (verified in tests, `test/beautify-outline.test.ts:168`).
StyLua, if ever installed, is spawned **once per call** (`runStylua`, `beautify.ts:791`; 10 s timeout,
`--syntax luau` on stdin) — there is no batch mode in the shipped code.

Measured clean-room (`allowStylua:false`) over all 3,291 unique decompiled texts:

| Result | Value |
|---|---|
| Token-equivalence (kind + decoded-string-value sequence identical before/after) | **3,282 / 3,282 lex-ok scripts** (9 lex-error scripts pass through unchanged, `ok:false`) |
| Scripts changed | 2,625 / 3,291 (79.8%) — but only −366,415 B (**−3.13%**), i.e. whitespace normalisation |
| Time | 695 ms total, **0.21 ms/script** → ~10 s projected for 46,395 instances, ~1 s for the 5,018 decompiled instances; dedupe makes instance-level cost track uniques |
| Sample (n=60) line metrics | weighted avg line 28.9→27.4 chars; >120-char lines 0.38%→0.26% (absolute −0.12 pp) |

Opt-ins measured on the sample: `cleanup:true` applied `strip-provenance-header` on **60/60 scripts — it strips our
own SI header** (the rule regex `/decompiled\s+by\b/i`, `beautify.ts:494`, matches `-- Decompiled by Roblox-MCP…`).
`rename:true` produced only **9 renames across 6 of 60 scripts** (single-binding, collision-checked per
`beautify.ts:657`) — negligible against the 7.57% placeholder-ident upper bound, and correctly conservative.

## 4. Locus options

### (a) Loader capture-time light cleanup — reject
Trailing whitespace is 5 lines corpus-wide; the header is already swapped (`siSwapDecompilerHeader`,
`loader.lua:8855`, verified 100% with 0 remnants). Anything beyond that in Luau means pattern-matching source text
without a lexer: `gsub` cannot distinguish code whitespace from whitespace inside long strings/comments, so even
"light" formatting is not provably semantics-preserving — and capture time is exactly where the budget already
collapsed into 41k timeouts. Adding per-script string work inside the decompile race trades real sources for
cosmetics on the survivors.

### (b) Host post-process beautify on retrieve/export — reject as a stored-artifact path
Retrieve today copies file bytes verbatim (`src/host/saveinstanceRetrieve.ts:558`, 256 MiB cap). Beautifying there
means parsing the RBXL host-side, rewriting every `Source` payload, and re-framing chunk lengths — a second,
inverse serializer whose bugs risk Studio-openability and whose output no longer hash-matches the captured artifact
(provenance: retrieve returns SHA-256 over stored bytes). Export has no host locus at all (client writes slices
directly). Gain measured above is −3.13% whitespace bytes; StyLua is absent on this host and per-call spawn at
3,291–46,395 scripts is 100 s+ of process overhead for a formatter whose layout decisions (line splitting, table
wrapping) the clean-room deliberately does not make. The existing `script_beautify` tool already serves the
legitimate use case — one script, on demand, live script never modified.

### (c) Do nothing beyond header swap — **recommended**
Cost zero, risk zero, artifact byte-identical to capture. The measured defects layout cannot fix (placeholder
rate, placeholder local names, long float literals) are routed to their actual owners: timeout budgeting/dedupe
for placeholders; the existing opt-in `rename` for names (deliberately conservative); nothing for float literals —
re-formatting them changes values and is out of scope for any beautifier.

## 5. Frozen reopen criteria (numeric)

Reopen the locus decision only if a fresh export shows, on ≥1,000 unique decompiled scripts:
1. **Trigger:** composite malformed-layout line rate (odd-indent ∪ tab-indent ∪ trailing-whitespace ∪ >160 chars)
   **> 2.0% of lines** (this artifact: ≤0.28%), **or** `goto`+label density **> 1.0/kloc** (this artifact: 0.003),
   **or** header remnants > 0 on > 1% of decompiled scripts (this artifact: 0%).
2. **Efficacy:** the candidate locus reduces that composite by **≥ 50% relative and ≥ 1.0 pp absolute** on the same
   sample, and reduces >120-char lines by ≥ 30% relative.
3. **Safety:** token-equivalence diffs = **0** on the full harness (§6), parse errors introduced = 0, SI header
   intact on 100% of outputs, placeholders byte-identical, dedupe grouping preserved.
4. **Cost:** total projected time ≤ 120 s and ≤ 50 ms p95 per script at 46k scripts / 24 MB source, with StyLua
   pinned by version+path if used (absent-StyLua clean-room-only is acceptable if criteria 1–3 pass).

Until all four hold simultaneously, (c) stands. Note criterion 2's absolute floor (≥1.0 pp) is unreachable when the
trigger rate is 0.28% — that is intentional: it prevents adopting a pipeline whose entire measurable effect is
single-digit lines.

## 6. Acceptance-test design (for any future locus; also guards (c))

1. **Token-equivalence harness:** for each fixture/corpus script, tokenise before/after with the shipped lexer;
   assert identical `(kind, value)` sequences (string values decoded) and identical lexer-error sets. Corpus replay
   is scratch-only (real exports are never committed); CI fixtures use synthetic Luau covering long strings,
   block comments, `goto`/labels, varargs, and malformatted input (pass-through assertion).
2. **Parse-equivalence:** after-stage tokenises with 0 errors whenever before-stage did; StyLua path additionally
   requires exit 0. (Token-eq + clean parse is the host-side parse-equivalence available without a Luau compiler;
   a `loadstring` compile check inside a live client is explicitly *not* part of this design.)
3. **Header preservation:** SI header survives any post-process byte-identically (regression test for the
   §3 cleanup collision if `cleanup:true` is ever wired anywhere near SI sources — rule must exempt the SI header).
4. **RBXL round-trip (only if a rewrite locus is ever adopted):** re-walk output; assert chunk count, class table,
   per-class instance counts, `Source` count, and `END`-at-EOF unchanged; only `Source` payloads may differ.
5. **Metric snapshot:** before/after composite artifact rate on the fixture corpus; assert §5 thresholds.
6. **Placeholder passthrough:** placeholder payloads byte-identical (beautify is never applied to them).
7. **Dedupe preservation:** identical inputs map to identical outputs (hash-grouping invariant).

## Bugs found

- **`cleanupDecompiled` strips the SI header it should preserve.** `strip-provenance-header` (`src/analyze/beautify.ts:493`)
  removes leading `-- decompiled by …` comment lines; the mandated capture header is `-- Decompiled by Roblox-MCP …`
  (`roblox/loader.lua:8849`). Measured: `cleanup:true` fired on 60/60 sampled SI sources. Harmless today (nothing wires
  `cleanup` into saveinstance paths — `script_beautify` defaults are off), but it is a loaded foot-gun for any future
  retrieve-side wiring, and it silently defeats the user-required attribution swap. Fix when (b) is ever revisited:
  exempt the exact SI header lines in the rule, with a regression test (§6.3).
- **Placeholder rate contradicts the "should be 0 now" premise:** 41,377/46,395 (89.18%) of sources in this artifact are
  `decompile_timeout` placeholders (41,376) + 1 `decompile_failed`. Whatever fixed placeholders for smaller exports did
  not survive 44,859 ModuleScripts against the time budget. This dominates every readability number above and belongs to
  the capture-budget owner, not to beautification.

## Did not work well

- StyLua is absent on this host (`where stylua` fails, env unset), so the StyLua branch could only be assessed from
  code (`resolveStylua`/`runStylua`), not timed or diffed. All measured beautify numbers are clean-room; a StyLua
  corpus run remains unverified.
- The placeholder-local regex is an upper bound (it counts legitimate `__x` idioms), so the 7.57% figure overstates
  pure decompiler naming debt; the `rename:true` yield (9 renames/60 scripts) is the trustworthy lower signal.
- Two scratch-walker bugs (a TDZ shadowing bug silently zeroing corpus token counts on the first pass) were caught only
  because the aggregate looked impossible (`returnsPerKloc: 0`); the rerun is the source of the corpus numbers. Scratch
  code is throwaway by design, but the episode argues for asserting non-zero sanity invariants in any future harness (§6.1).
- Sample stratification by length over-weights small scripts versus instance frequency; corpus-unique numbers are given
  alongside throughout so no conclusion rests on the sample alone.

## Wishes

- A checked-in, synthetic RBXL fixture generator (tiny classes, known `Source` payloads incl. placeholders, long
  strings, lex-error scripts) so the §6 harness runs in CI without real game exports.
- The SI-header exemption in `cleanupDecompiled` (§Bugs) landed as a standalone fix with its regression test, whether
  or not (b) is ever adopted — provenance headers should never be strippable by a generic decompiler-artifact rule.
- A pinned StyLua binary (version + `ROBLOX_MCP_STYLUA_PATH` documented in setup) if a future export ever trips the
  §5 trigger, so the StyLua branch is measured rather than assumed absent.
- Capture-side counters distinguishing timeout causes (fair-share allocation vs orphan cap vs dedupe-key cost) in the
  export result, so the 89% placeholder rate can be attacked with data instead of inference.
