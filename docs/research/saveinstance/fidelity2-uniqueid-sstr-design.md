# UniqueId omission + SSTR real MD5 — micro-optimization design (fidelity2, A3)

- **Cell:** `roblox-mcp-8bybl8-mxvt6vmjkca` (title "A3 UniqueId omission and SSTR MD5 experiment
  design", epic `roblox-mcp-8bybl8-mxvt6vl0rty`) · **Coordinator:** RedMountain · **Agent:** RedStar
- **Status:** docs / offline-measurement only. No tracked edits, no live client, no Studio claim.
  Both optimizations are **flag-gated designs with a Studio-acceptance gate owned by the
  coordinator**; nothing here asserts Studio behaviour that was not measured.
- **Inputs:** MIT `rojo-rbx/rbx-dom@9b2a1d2` (2026-12-16, pins per `serializer-design.md` §8.2):
  `docs/binary.md` §UniqueId (type `0x1f`), `database.json` (version `[0,751,0,7511587]`, 983
  classes), `rbx_types/src/unique_id.rs`, `rbx_binary` deserializer/serializer `state.rs`;
  `docs/research/saveinstance/fidelity-visual-gap-audit.md` (baseline G5) and
  `fidelity2-lz4-design.md` §2 (same-file chunk measurement); current `roblox/loader.lua` traced
  by function/line in §1/§2. Executor-API facts from `research/executor-api.json` (`crypt.hash`
  row) and `research/deep-tests.md` t044.

**Decision (one line):** ship **(a)** a binary-only, default-OFF `omitZeroUniqueIds` flag that
drops both zero-valued `0x1f` PROP chunks (`UniqueId` + `HistoryId`), safe-default zero-write
retained when OFF, promoted only after a recorded coordinator Studio-open acceptance; and
**(b)** a probe-verified SSTR MD5 path (`crypt.hash(s,"md5")` tried once against known vectors,
zero-hash retained with an explicit reason code otherwise) — with the caveat in §1.3 that if the
A2 LZ4 host post-processor lands, (a)'s size win collapses to ~0.01% and should be reprioritised.

---

## 1. UniqueId omission

### 1.1 Measured cost on the current file (re-measured, this cell)

Subject: **`si-12236693-853320.rbxl`** (Frost `.roblox-mcp/exports`), **59,112,285 B**,
SHA-256 `dc5b237c99244cb1fa0b7802bdd7b862165335ae9352a97024fa383b1c2749c6` (matches the A2
LZ4 cell's subject hash). Header: version 0, 316 classes, 153,241 instances. Walked offline
with a read-only temp walker (chunk framing per `binary.md` §Chunk Format: 16 B header,
`compLen==0` ⇒ body is chunk data): 3,990 chunks (1 SSTR, 316 INST, 3,671 PROP, 1 PRNT, 1 END),
walk ends exactly at EOF, **0 compressed chunks** (pure v1 file).

`0x1f` PROP chunks present: **492** — `UniqueId` ×246 and `HistoryId` ×246 (one per class whose
merged property list reaches the `Instance` root; §3). Every covered instance carries exactly
one value of each, **16 B/value** (`index u32 + time u32 + random i64`, byte-interleaved across
the array per `binary.md`), and **all 246+246 chunk tails are all-zero** (no nonzero chunk):

| Property (`0x1f`) | PROP chunks | Instances covered | Instances w/o chunk | Value bytes (16 B × inst) | Chunk-body bytes* | On-disk chunk bytes† | % of file (value) | % of file (on-disk) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `UniqueId` | 246 | 145,669 | 7,572 (70 classes) | 2,330,704 | 2,334,886 | 2,338,822 | 3.95% | 3.96% |
| `HistoryId` | 246 | 145,669 | 7,572 (70 classes) | 2,330,704 | 2,335,132 | 2,339,068 | 3.95% | 3.96% |
| **Combined** | **492** | **291,338 values** | — | **4,661,408** | **4,670,018** | **4,677,890** | **7.886%** | **7.913%** |

\* chunk-body = `classId u32 + nameLen u32 + name + typeId u8 + values` (the unit the A2 LZ4
cell measured; header overhead is 17 B/`UniqueId` chunk, 18 B/`HistoryId` chunk).
† on-disk = chunk-body + 16 B chunk header per PROP. Dropping the PROP saves †; the
value-payload-only figure (4,661,408 B, **7.886%**) is the honest headline comparable to the
baseline audit.

Cross-check against the baseline audit (`fidelity-visual-gap-audit.md` G5: 143,838 zeroed
values, 2,301,408 B, **7.17%** on the older `si-6939772` file): re-walked here as a control —
207+207 chunks, 71,919 instances ×2, 1,150,704 B per property, 2,301,408 B combined on a
32,122,527 B file = **7.164%**, reproducing the audit exactly. Five sibling exports
(`si-5662573/6112006/6482690/10139577`, 12.8–34.5 MB) show the same shape: 3.58–6.68% per
property, 100% zero chunks, 0 nonzero `0x1f` chunks in any file. So the current-file numbers
above are not an artefact of one walk.

Top contributors (current file, per property): ModuleScript 44,859 inst (717,744 B), UIStroke
11,898, TextLabel 11,427, ImageLabel 9,386, Frame 9,067, ParticleEmitter 6,924.

### 1.2 Is `UniqueId` required-serializable, or omittable? (MIT spec evidence)

- `binary.md` §UniqueId: type **`0x1f`**, three fields `index u32 / time u32 / random i64`,
  arrays byte-interleaved. The spec defines the *encoding*, not a reader requirement that a
  `UniqueId` PROP chunk exist per class.
- `database.json`: exactly **two** properties of datatype `UniqueId`, both defined once on
  `Instance` and inherited everywhere: `Instance.UniqueId` (`Scriptability: None`,
  tags `[NotReplicated]`, `Kind.Canonical.Serialization: "Serializes"`) and
  `Instance.HistoryId` (`Scriptability: None`, tags `[Hidden, NotReplicated, NotScriptable]`,
  same Kind). **`"Serializes"` describes what the serializer emits; it is not a reader-must.**
- `DefaultProperties`: **944 classes** carry explicit all-zero defaults for both
  (`"UniqueId": "00000000000000000000000000000000"`, same for `HistoryId`). Reader semantics
  in `rbx_binary`'s deserializer fill absent properties from these defaults — an absent
  `UniqueId` PROP therefore decodes to the identical all-zero value the current loader writes.
- `rbx_types::UniqueId::nil()` is documented: *"This value may appear multiple times in a
  Roblox file safely"* — the all-zero value is a legal, repeatable placeholder, which is
  exactly why our zero-write opens anywhere at all. Studio regenerating fresh IDs on load is
  the *expected* consumer behaviour for `NotReplicated`/`None`-scriptability identity fields,
  but **that specific Studio behaviour is not proven by the MIT spec** and is the acceptance
  gate in §1.5 — no Studio claim is made here.
- Internal precedent (already shipped behaviour, not new risk shape): the 70 classes in the
  current file with **no** `UniqueId`/`HistoryId` chunk at all (7,572 instances — classes
  whose `SI_DB` chain misses the `Instance` row, so `siMergedProps` falls back to
  `{Name, archivable}`) already exercise the absent-PROP path in every export. Omission
  extends an existing, walker-validated shape; it does not introduce a new chunk kind.

**Conclusion:** omittable at spec level (absent ⇒ all-zero default ⇒ byte-value-identical to
today's zero-write). The only open question is Studio's *repair/regeneration* behaviour, which
is empirical — hence default-OFF + acceptance gate, not a silent default change.

### 1.3 Interaction with A2 LZ4 (prioritisation warning)

A2 measured these same chunks compressing at ratio **0.0040** (ModuleScript pair:
717,762 B → 2,844 B). Under the LZ4 host post-processor, dropping all 492 `0x1f` chunks saves
≈ 492 × ~6 B compressed ≈ **3 KB on a 9.5 MB file (0.03%)**, not 4.68 MB. Omission is a
**v1-uncompressed-format** win (7.91% of today's files, and less client-side emit work); if LZ4
is adopted it becomes cosmetic. Recommendation: implement LZ4 first; treat omission as a
cheap follow-on (drop the flag default-flip gate paperwork if LZ4 lands first — see §5).

### 1.4 Variant design (flag, default OFF)

- **Payload flag:** `omitZeroUniqueIds` (boolean, binary only). Default `false`. XML mode
  ignores it (recorded in counters as `xmlIgnored` — XML `<UniqueId>` zero elements are
  32 chars/instance ≈ 4.7 MB text on this place, but XML reader expectations differ; out of
  scope for v1, noted in §5).
- **Scope:** drops **both** `UniqueId` and `HistoryId` `0x1f` columns (identical cost, identical
  zero semantics — dropping only one halves the win for no safety gain). Named `omitZero…`
  because the contract is "omit columns we provably write as all-zero", not "omit identity".
- **Implementation point:** filter at **emit time**, not in `siMergedProps`. The merge layer
  (`siMergedProps`, `loader.lua` ~L9633) caches per className in `siMergedCache` with no flag
  dimension — filtering there would poison the cache across exports with different flags.
  Instead, in the binary PROP loop (~L10484) and (for counter symmetry) XML loop (~L10429),
  `continue` past merged props with `typeId == "1f"` when `ctx.omitZeroUniqueIds`, i.e. skip
  `siEncodeColumn`/chunk emission entirely. `ctx` gains the flag in `siNewCtx` (~L10660,
  alongside `ctx.format`/`ctx.noscripts`) via `p.omitZeroUniqueIds == true`.
- **Fallback (flag OFF, today):** unchanged — `siEncodeColumn` `1f` branch (~L8783) pushes
  `string.rep("\0",16)` per value; `siZeroForType("1f")` returns `""` (~L8519). The flag is
  the only delta; OFF must be byte-identical to current output (regression-pinned, §1.6).
- **No protocol bump for the flag itself** (it changes emitted bytes within the existing
  uncompressed-v1 framing, exactly like `noscripts`); a default-flip after Studio acceptance
  is a behaviour change the coordinator records, still no bump (reader side is unchanged).

### 1.5 Studio-acceptance gate (coordinator-owned, the only gate)

1. Export a **small root** (≤ a few hundred instances, mixed classes incl. a script class and
   services) with `omitZeroUniqueIds=true` in binary mode (§1.6 fixtures A/B).
2. Coordinator opens variant B in Roblox Studio: must open **without repair/error dialogs**,
   instance count and hierarchy identical to variant A, scripts present.
3. Re-save from Studio and reopen: ids regenerate (acceptable) and remain stable; no
   `UniqueId` collision warnings in Output.
4. Record verdict (date, Studio version, file SHA-256s) in the epic; only then may B1 flip the
   flag default. **A3 (this cell) makes no Studio claim** — steps 1–3 are fixture generation
   (B1/B3) + coordinator verification.

### 1.6 Variant generation + checksum plan

Generation (identical client/session/root, flag is the only input difference):

- **Fixture A (control):** binary export, flag absent/false → expected: 492-class shape as
  today, `0x1f` chunks present, all-zero.
- **Fixture B (variant):** same root, `omitZeroUniqueIds=true` → expected: zero `0x1f` PROP
  chunks; every non-`0x1f` chunk **byte-identical and in the same order** as A.
- Byte-delta prediction (assertable by the walker): `saved = Σ_classes [16 (chunk hdr) +
  4 + 4 + len(name) + 1 + 16·n]` over classes with an `Instance`-chain `0x1f` column — for the
  §1.1 file: **4,677,890 B** (UniqueId 2,338,822 + HistoryId 2,339,068). For a fixture this is
  computable exactly from its INST counts before running.
- Checksums: SHA-256 of A and B recorded in the result envelope (`variantChecksums`); walker
  diff = chunk-name multiset diff (only `PROP` `0x1f` deletions), per-chunk hash list diff,
  header `instanceCount`/`classCount` equality. **Unit fixture (offline, no client):** reuse
  the existing serializer fixture harness shape — synthetic 3-class tree (Folder(3) + Part(2)
  + ModuleScript(1), one service) with a stubbed `siEncodeColumn`… simpler: assert on the
  *merged prop list + emit filter* via the loader-statics test pattern already used for
  `siMd5Bytes` shape checks (test/ suite, `npm test`): (i) flag OFF ⇒ prop list contains both
  `1f` entries; (ii) flag ON ⇒ emit loop skips both, counters increment by class count;
  (iii) XML path unaffected. Live fixture (A/B above) remains the acceptance evidence — unit
  tests prove the filter, not Studio.

### 1.7 Counters (result envelope, additive)

```json
"uniqueIdOmission": {
  "enabled": false,
  "chunksOmitted": 0,        // 492 on the §1.1 file when enabled
  "instancesAffected": 0,    // 145,669
  "bytesSaved": 0,           // 4,677,890 (on-disk incl. chunk headers)
  "xmlIgnored": 0            // 1 when format=xml and flag set
}
```
Always present (even when disabled) so B3 walker deltas can assert `chunksOmitted==0` on the
default path. Sibling of the existing `sstrHash` top-level field (~L10621).

---

## 2. SSTR real MD5

### 2.1 Current path in `roblox/loader.lua` (traced)

- Resolution: `ctx.cryptHashFn = resolveName("crypt.hash")` in `siNewCtx` (~L10730), nilled
  unless `isFunctionValue` (type/`typeof` == `function`).
- `siMd5Bytes(s)` (~L10347): `pcall(fn, s, "md5")`; on error/nil retry `pcall(fn, s)`; accept
  `#h==16` (raw) or `#h==32` (hex-decode via `tonumber(...,16)`); **any other length ⇒ nil**
  (no per-length diagnostics).
- SSTR pre-pass (~L10378): `sstrRegister("")` seeds index 0; deduped `0x1c` reads fill the
  table. Gate (~L10403): `ctx.sstrHash="md5"` **iff** `hashFn~=nil and #sstrList>1 and
  siMd5Bytes(sstrList[2])~=nil`; else stays `"zero"`.
- Emit (~L10466): per entry, `hashBytes = 16 zero bytes`, replaced by `siMd5Bytes(s)` when
  mode is `"md5"` — i.e. the current code re-probes (up to 2 pcalls) **per string**, not once.
- Result envelope already carries `sstrHash: "zero"|"md5"` (~L10621) — but **no reason** when
  zero. The deviation is recorded; its cause is not.

### 2.2 Why the zero-hash deviation persists despite `crypt.hash` in the Frost scan

Ranked by evidence (all offline; no live probe in this cell):

1. **`#sstrList > 1` gate never fires on real exports (dominant cause).** Every measured file
   (§1.1 + five siblings) has SSTR `count=1`, the single empty string — all `0x1c` reads
   collapse to `""` (the documented A4 pattern). With one entry the gate is false by
   construction, regardless of `crypt.hash`. The "deviation" is currently *vacuous*: there is
   no non-empty string whose hash could be wrong. Fixing MD5 without fixing `0x1c` reads
   changes exactly one 16-byte field (MD5("") vs zeros) — still worth doing correctly (§2.3),
   but expectations must match: **real MD5 only becomes observable once `0x1c` reads produce
   distinct strings.**
2. **Default-algorithm length trap.** `research/executor-api.json` (`crypt.hash` row): Frost is
   `not_documented`; documented default varies by executor (sha256 in Wave examples, sha384
   elsewhere), *"output encoding (hex vs raw) varies"*. If Frost's `crypt.hash(s,"md5")`
   errors (algo unsupported) **or** its two-arg form ignores/rejects `"md5"`, the fallback
   `pcall(fn, s)` returns a sha256/sha384 hex string (64/96 chars) → `siMd5Bytes` returns nil
   on length → silent zero. If instead Frost returns md5 hex (32) the current code already
   works — scan presence alone cannot distinguish these; only a **vector-checked probe** can.
   Note the scan (`probeDottedMember`, ~L1694) proves *presence* (parent table + member read),
   never *callability with `"md5"`* — presence in the Frost scan (live-verification docs:
   `crypt.hash` present on Frost#2298/#3308/#8561) is therefore **not** evidence the md5 path
   can succeed. This is the signature/algo-arg gap the task asks about: unknown until probed
   with real calls.
3. **Resolution ≠ scan env.** `resolveName` searches `GENv → _G → SHARED`; the scan's dotted
   probe resolves the parent the same way, so a present scan *usually* implies resolvable —
   but a scan cached from an earlier loader/executor attachment, or `crypt` exposed only as
   `syn.crypt.hash` (alias row exists in `research/deep-executors.json`), yields scan-present
   yet `ctx.cryptHashFn==nil`. `isFunctionValue` also nils C-closures whose `typeof` is not
   exactly `"function"`. No counter distinguishes these today.
4. **Per-string re-probing hides failures.** A mid-table failure (e.g. one string that makes
   the executor's hash error) silently zeroes just that entry (`mb==nil` keeps zeros,
   ~L10471) with mode still `"md5"` — mixed tables, no signal.

### 2.3 Design: probe once, verify vectors, hash once per unique string

**Probe (once per export, in `siNewCtx` after resolution, replacing the L10403 gate):**

Try in order, each `pcall`-wrapped, against known vectors (§2.5):

1. `fn("", "md5")` and `fn("abc", "md5")` — accept `raw16` iff bytes equal MD5 raw;
   accept `hex32` iff hex-decode equals MD5 raw. Record `sstrHashMode="md5-raw"|"md5-hex"`.
2. `fn("abc")` (no algo) — accept **only** if result equals MD5("abc") in raw or hex form
   (this kills the sha256-default trap: a 64-char sha256 fails the equality check, not just
   the length check). Record mode `md5-default-raw|md5-default-hex`.
3. `fn("abc", "MD5")` (uppercase) — same acceptance rule (cheap, covers case-sensitive algo
   tables).
4. Else mode `"none"` → zero-hash fallback, reason recorded (below).

Probe strings are fixed literals — side-effect-free pure computation, within the repo's probe
rules (no I/O, no hooks). The probe result is cached on `ctx` (`ctx.sstrHashMode`,
`ctx.sstrHashFn` already-resolved fn); **all per-string hashing reuses the winning call shape**
(no per-string mode sniffing, no double pcall).

**Emit:** for each deduped entry (already unique — `sstrIndex`), compute the 16-byte hash
**once** via the probed shape; store in a parallel `hashByIndex` table during the pre-pass
(or compute lazily at emit, still once per index). On any per-string error/non-string return:
zero-fill **that entry**, increment `sstrHashFailures`, continue (never abort the export).
Existing `siSliceTick` yielding covers the loop at 45k scale.

**Gate change:** drop the `#sstrList > 1` condition — probe success alone decides the mode;
the single `""` entry then correctly gets MD5("") (`d41d8cd9…`) instead of zeros. (If F6's
Studio verdict (§2.6) says Studio *requires* real MD5, this also removes the vacuous-deviation
case.)

**Deviation recording (additive, keeps `sstrHash` field):**

```json
"sstrHash": "md5",            // existing field, unchanged vocabulary
"sstrHashMode": "md5-hex",    // md5-raw|md5-hex|md5-default-raw|md5-default-hex|none
"sstrHashReason": "ok",       // ok|no-fn|probe-mismatch|empty-table
"sstrHashFailures": 0,        // per-string failures after probe ok
"sstrHashMs": 0               // measured probe+hash wall time (os.clock deltas)
```
`no-fn` covers both resolution-nil and `isFunctionValue` rejection — §2.2(3) remains
indistinguishable without a separate resolution counter; add `cryptHashResolved: boolean` to
the envelope diagnostics to close that gap cheaply (B2 may surface it; loader-side only here).

### 2.4 Cost at ~45k-entry SSTR scale

Assumes the (currently hypothetical, §2.2.1) state where `0x1c` reads yield ~45,000 distinct
strings. Hashing is **once per unique string** (the table is already deduped — this is the
whole cost question and it is linear in distinct strings, not references):

- 45,000 native `crypt.hash` calls + 45,000×16 B concat. Even at a pessimistic 10 µs/call
  (pcall + native MD5 over a typical ≤1 KB string) ≈ **0.45 s**; at 2 µs ≈ 0.09 s. String bytes
  hashed total ≈ `Σ|s|` (9 MB at 200 B avg) — negligible for native MD5.
- Current code's worst case is worse: up to **2 pcalls per string** (90,000) plus repeated
  failing probes every entry. The design's single-shape reuse is strictly cheaper.
- No pure-Luau MD5 is proposed (would be ~100× slower and is the fragile path A2 rejected for
  LZ4 by the same reasoning). Budget gate for B3: `sstrHashMs` must be **< 5% of total export
  wall time** on the live fixture; counters make this checkable from the envelope alone.
- Memory: `hashByIndex` adds 16 B × 45,000 ≈ 0.72 MB — acceptable; alternatively compute at
  emit with no extra table (recompute-once-per-index at emit is identical cost). Design picks
  emit-time compute (no new table, reuses existing loop).

### 2.5 Hex test vectors (known string → MD5 bytes)

Acceptance is byte-equality against these (raw = the 16 bytes; hex = lowercase hex of raw):

| Input | MD5 hex | Raw bytes (hex notation) |
|---|---|---|
| `""` | `d41d8cd98f00b204e9800998ecf8427e` | `d4 1d 8c d9 8f 00 b2 04 e9 80 09 98 ec f8 42 7e` |
| `"abc"` | `900150983cd24fb0d6963f7d28e17f72` | `90 01 50 98 3c d2 4f b0 d6 96 3f 7d 28 e1 7f 72` |
| `"The quick brown fox jumps over the lazy dog"` | `9e107d9d372bb6826bd81d3542a419d6` | `9e 10 7d 9d 37 2b b6 82 6b d8 1d 35 42 a4 19 d6` |

Probe uses `""` + `"abc"` (two vectors, catches both length and content errors; uppercase-hex
returns are normalised before comparison — `tonumber(...,16)` already handles `A-F`).
Unit tests (offline, stub `cryptHashFn`): raw16 fn, hex32 fn, sha256-default fn (must yield
`none`/`probe-mismatch`), erroring fn, non-function resolution. This is the loader-statics
pattern already used for `crypt.hash` sha256 shape probes in `research/auto-tools.json`
(`probe.crypt_hash`: `sha256('Wave')` is 64 hex — same vector discipline, md5 flavour).

### 2.6 Studio gate for SSTR (existing F6, unchanged ownership)

`serializer-design.md` §1.1/F6 already gates this: a file with ≥2 identical SharedString
values and zero hashes opens in Studio ⇒ deviation is shippable; rejection ⇒ real MD5 becomes
Tier-0. This design makes MD5 *correct when available* without waiting for F6, and keeps the
zero fallback honest (reason-coded) when unavailable. **No Studio verdict is claimed here**;
F6's minimal fixture (2 identical non-empty `0x1c` values) presupposes §2.2.1 is fixed — B1
should sequence: fix `0x1c` read collapse → F6 fixture becomes constructible → coordinator
Studio verdict → md5-vs-zero default decided by that verdict, probe machinery regardless.

---

## 3. Exact B1 implementation checklist (single owner: `roblox/loader.lua`)

**UniqueId omission:**
1. `siNewCtx` (~L10669, beside `ctx.format`): `ctx.omitZeroUniqueIds = (p.omitZeroUniqueIds == true)`
   and `ctx.uniqueIdOmission = {enabled=…, chunksOmitted=0, instancesAffected=0, bytesSaved=0, xmlIgnored=0}`.
2. Binary PROP loop (~L10484): before column encode, `if ctx.omitZeroUniqueIds and typeId=="1f"
   then <count chunk/instances/bytes; continue> end` — bytes accounting must use the §1.6
   formula (16 + 4 + 4 + len(serial) + 1 + 16·#refs) so `bytesSaved` predicts file delta exactly.
3. XML loop (~L10429): same guard sets `xmlIgnored=1` once (no omission in XML v1); normal
   zero-element emission unchanged.
4. Do **not** touch `siMergedProps`/`SI_DB` (generator-owned DB) or `siEncodeColumn`'s `1f`
   branch (fallback path). Do not rename/move existing counters.
5. Result envelope (~L10621, beside `sstrHash`): emit `uniqueIdOmission` always.

**SSTR MD5:**
6. Replace `siMd5Bytes` (~L10347) with a probe-produced hasher: `siSstrProbe(ctx)` returning
   `(mode, fnShape)` per §2.3; delete the per-call length-sniffing double-pcall. Keep a
   thin `siSstrHash(ctx, s)` that applies the probed shape and zero-fills on failure.
7. Pre-pass (~L10378): run probe once (vectors §2.5), set `ctx.sstrHashMode/Reason`;
   remove `#sstrList>1` from the gate. Emit loop (~L10466): `hashBytes = siSstrHash(ctx, s)`,
   count failures, time the whole phase into `sstrHashMs` (os.clock around pre-pass hashing).
8. Result envelope: add `sstrHashMode`, `sstrHashReason`, `sstrHashFailures`, `sstrHashMs`,
   `cryptHashResolved`. `sstrHash` vocabulary unchanged (`"zero"|"md5"`) for envelope compat.
9. XML `md5="RBX<i>"` pseudo-attribute (~L10412): unchanged (not real MD5, pre-existing;
   XML has its own reader expectations — out of scope, noted §5).

**Tests (B1 lands code; tests may be B2-owned per epic split — checklist for whoever):**
10. Offline unit (existing loader-statics harness): (a) flag OFF ⇒ byte-identical fixture
    hash vs pre-change golden; (b) flag ON ⇒ zero `0x1f` chunks, counters exact (§1.6
    formula on the synthetic tree); (c) SSTR probe: raw16/hex32/sha256-default/erroring/
    unresolved stubs → modes+reasons per §2.3/§2.5; (d) mixed-failure table → zero entry +
    `sstrHashFailures=1`, export continues.
11. Live fixture (B3): A/B small-root exports §1.6 + walker diff; coordinator Studio gate
    §1.5 recorded before any default flip. `npm test` must stay green throughout (Node side
    does not prove Studio — say so in the B3 report).

**Explicitly not in B1:** flag default flip, XML omission, `syn.crypt.hash` alias resolution
(needs a catalog/scan entry first — B2 decision, §5), pure-Luau MD5, protocol bump.

## 4. Sequencing recommendation

1. **SSTR probe machinery (§2.3)** — independent, strictly-better hashing, no Studio risk
   added (fallback preserved); land with B1.
2. **A2 LZ4** — dominates §1's win by ~1000× on size grounds.
3. **UniqueId omission flag (§1.4)** — land the flag+counters with B1 (cheap, reversible),
   but only flip its default after (a) LZ4 disposition is known and (b) the §1.5 Studio gate
   is recorded. If LZ4 lands first, omission may be demoted to "available option, default OFF
   permanently" — the counters still earn their keep as regression pins.

## 5. Open questions / explicitly unverified

- **Studio regeneration of absent `UniqueId`/`HistoryId`** — spec-supported (default fill),
  Studio behaviour unverified until §1.5 runs. Also unverified: whether Studio *requires*
  `HistoryId` for undo-history identity in a way omission could disturb (dedup/merge flows).
- **XML omission** — not designed; XML `<UniqueId>` elements may be expected by some readers.
- **Frost `crypt.hash` concrete behaviour** (algo support, encoding, default) — §2.2.2 lists
  the possibilities; only the §2.3 probe (live, B3) resolves which. `syn.crypt.hash` alias
  would need a scan-catalog entry before `resolveName` may use it (repo rule: no guessing
  executor APIs; presence tier ≠ callability — the probe is the callability proof).
- **45k-entry SSTR** is a design scale from the task brief, not a measured table (today: 1).
  §2.4 costs are arithmetic bounds, to be replaced by `sstrHashMs` measurements at B3.
- ADR for `database.json` pin `9b2a1d2` vs local clone HEADs — the local temp clones used for
  §1.2 matched the pin's content for every cited fact (only `Instance` defines the props;
  944-class defaults); B1 must re-verify at the pinned SHA per `serializer-design.md` §8.3.

## Bugs found

- **`siMd5Bytes` silent length-rejection masks the default-algorithm trap** (`loader.lua`
  ~L10347): when `crypt.hash(s,"md5")` errors, the no-algo fallback returning sha256/sha384
  hex is discarded by the `#h==16|32` check with nil — indistinguishable from "no crypt
  library" in every artifact produced so far. Any executor whose default hash is not MD5
  hits this. Fixed by design §2.3 (vector equality, not length).
- **Gate condition makes MD5 unreachable on all current exports** (~L10403): `#sstrList>1`
  combined with the `0x1c` collapse-to-empty means `sstrHash="zero"` unconditionally today,
  even on Frost where the scan proves `crypt.hash` present. The envelope field therefore
  currently carries zero diagnostic value about `crypt.hash`.
- **Per-string re-probing** (~L10470): worst case 2 pcalls/string and mixed zero/real tables
  with mode still `"md5"` — correctness-by-luck, no failure counter.

## Did not work well

- **Re-arm routing cost a recon cycle:** the re-arm instruction pointed at epic
  `roblox-mcp-8bybl8-mxvqij24r3f` cell "A3:" — that epic's A3 is Terrain feasibility; the true
  cell is `roblox-mcp-8bybl8-mxvt6vmjkca` under epic `…mxvt6vl0rty` (confirmed via
  `hive_cells`). One wasted resolution round; flagging so the coordinator's template gets the
  fidelity2 epic id.
- **No `.rbxl` under the repo** — the subject file lives only in the Frost exports dir
  (`…\Frost\data\Workspace\.roblox-mcp\exports\`), found via the A2 cell's temp walker script
  path rather than any in-repo pointer. A `fixture path` note in `serializer-design.md` would
  have saved the hunt (and §1.1's walkers were re-derived rather than reused, since the temp
  scripts are another cell's scratch).
- **PowerShell heredoc friction** on one offline probe (bash `<<EOF` rejected) — cost minutes,
  switched to a temp `.py` file. Minor; noted only because three such probes were needed.

## Wishes

- A **committed fixture walker** (e.g. `scripts/walk-rbxl.mjs`, read-only) so measurement
  cells stop re-deriving chunk framing in throwaway temp scripts — §1.1/§1.6's assertions
  would be one command for B3.
- The result envelope to carry **`cryptHashResolved` + `sstrHashReason`** (§2.3) — one probe
  run would have answered §2.2(3) retroactively for every past export.
- A2's LZ4 disposition **before** B1 schedules §1.4 — §1.3 shows the omission default-flip
  decision is mostly moot under LZ4; deciding order saves a Studio-gate cycle for ~3 KB.
