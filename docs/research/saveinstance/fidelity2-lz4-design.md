# LZ4 chunk compression for `.rbxl` — feasibility measurement + design (fidelity2)

- **Cell:** `roblox-mcp-8bybl8-mxvt6vm7rue` · **Epic:** `roblox-mcp-8bybl8-mxvt6vl0rty` ·
  **Coordinator:** RedMountain · **Agent:** CoolRiver
- **Status:** docs / offline-measurement only. No tracked edits, no live client, no package installs.
- **Decision (one line):** **host-side post-processor is the primary (and only v-next) compression
  path** — integrated into `saveinstance_retrieve`'s streaming copy, chunk-by-chunk, with the
  loader-side `lz4compress` route rejected for now (revisit conditions in §6). Loader output stays
  exactly the frozen v1 uncompressed framing (`serializer-design.md` §1 / D1).
- **Inputs:** `serializer-design.md` §1 (uncompressed v1 decision) + `github-survey.md` compression
  notes; MIT `rojo-rbx/rbx-dom@9b2a1d2` `docs/binary.md` fetched 2026-12-20 (pinned commits per
  serializer-design §8.2); current-tree spot checks in §5/§7. Compression-framing facts below are
  from the MIT spec, restated clean-room; no AGPL USSI-lineage code was consulted for compression
  (the survey records only that USSI's `Binary`/`DisableCompression` options are
  declared-but-unimplemented in the readable distribution, survey §2.2).

Normative **MUST/SHOULD/MAY** as in serializer-design. "Chunk data" below = the *decompressed*
payload of one chunk (what the per-type parsers consume); "body" = the bytes physically in the file.

---

## 1. Framing facts (MIT `binary.md` @ `9b2a1d2`, fetched for this cell)

Every chunk: 16-byte header then body — `Name` (4 bytes, NUL-padded), `Compressed Length`
(`u32` LE @4), `Uncompressed Length` (`u32` LE @8), `Reserved` (`u32` @12, always 0).

| Case | Body length in file | Meaning |
|---|---|---|
| `Compressed Length == 0` | `Uncompressed Length` | body **is** the chunk data (v1 form, spec-legal) |
| `Compressed Length != 0` | `Compressed Length` | body decompresses to exactly `Uncompressed Length` bytes |
| `END` chunk | — | **must never be compressed** (any mode); 9-byte `</roblox>` payload |

Algorithm selection for a nonzero compressed length is by the body's first 4 bytes: the literal
sequence `28 b5 2f fd` ⇒ **ZSTD** (a ZSTD frame follows the magic); anything else ⇒ **LZ4**, and
for LZ4 there is **no frame** — the raw LZ4 block begins immediately after the chunk header.
Two consequences the design must honour:

1. **ZSTD-magic collision guard.** An LZ4 block whose first 4 literal bytes happen to be
   `28 b5 2f fd` would be misread by every spec reader as ZSTD. An encoder MUST detect this and
   store that chunk uncompressed instead (§4). (Measured: 0 hits in 3,989 chunks of the §2 file,
   but the guard is one 4-byte compare — it is not optional.)
2. **Mixed files are legal.** Compression is per-chunk; a reader branches on each header. A file
   may mix compressed and uncompressed chunks freely (except `END`). This is what makes the
   per-chunk fallback in §4 spec-sound rather than a hack.

Reader-side requirement this creates for *our* walkers/tests (§7): branch on `compLen`, decode
LZ4 block to exactly `uncompLen` bytes, and treat a ZSTD-magic body as a labelled
`unsupported_zstd` — never pass it to the LZ4 decoder.

## 2. Offline measurement (mandatory part — done, host-only)

### 2.1 Method (discovered, not installed)

- Compressor: **python-lz4 4.4.5 already installed** in the environment's Python 3.13.17
  (`lz4.block.compress(..., store_size=False)` = raw LZ4 block, no frame, no size prefix —
  exactly the body form §1 requires). No Node LZ4 library is present (`lz4`/`lz4js` unresolvable,
  no `lz4` CLI on PATH) and `package.json` has no compression dependency — recorded here because
  the host design (§4.4) has to reckon with it. Nothing was installed.
- Subject: the executor-exported place file **`si-12236693-853320.rbxl`** in the Frost
  `.roblox-mcp/exports` dir — **59,112,285 B**, SHA-256
  `dc5b237c99244cb1fa0b7802bdd7b862165335ae9352a97024fa383b1c2749c6`. Header: version 0,
  316 classes, 153,241 instances. Scratch walkers were written under the OS temp dir
  (`lz4-measure-si12236693.py`, `lz4-measure2.py`), read-only over the artifact; the file was
  not modified.
- Walk: 32-byte file header, then chunk headers until EOF — **3,990 chunks** (1 SSTR, 316 INST,
  3,671 PROP, 1 PRNT, 1 END), walk ends exactly at EOF, **every chunk `compLen == 0`** (pure v1
  file), reserved fields all zero, `END` is the final chunk (offset 59,112,260, 9-byte payload).
- For each non-END chunk: LZ4-block-compress the chunk data; record sizes with the §4 fallback
  rule (compressed iff strictly smaller, else store uncompressed). Modes measured:
  python-lz4 **default** (primary — the fast single-pass mode an executor-class encoder
  approximates) and `high_compression` levels 3/9 (headroom reference only).

### 2.2 Results — default mode

| Type | Chunks | Uncompressed B | Stored B (fallback rule) | Data ratio | Fallback chunks (comp ≥ uncomp) |
|---|---:|---:|---:|---:|---:|
| PROP | 3,671 | 57,200,715 | 9,112,679 | **0.1593** | 1,497 |
| INST | 316 | 621,728 | 78,852 | **0.1268** | 198 |
| PRNT | 1 | 1,225,933 | 210,145 | **0.1714** | 0 |
| SSTR | 1 | 28 | 17 | 0.6071 | 0 |
| END | 1 | 9 | 9 (never compressed) | 1.0000 | — |
| **Total** | **3,990** | **59,112,285** (incl. 32 B header + 63,840 B chunk headers) | **9,465,574** | **0.1601** | 1,695 of 3,989 |

- **Total: 59,112,285 B → 9,465,574 B (−49,646,711 B, −83.99%)** under default-mode LZ4 with
  per-chunk fallback. Always-compress (no fallback) would be 9,468,934 B — the fallback only
  buys 3,360 B, but costs nothing and is required for incompressible chunks in general.
- Compress wall time (pre-installed C encoder, this host): **0.19 s summed compress calls,
  0.25 s wall** for the whole file (~296 MiB/s). Full decompress of all 3,989 compressed bodies:
  **0.15 s**. These numbers size the *host* budget; a pure-TS encoder will be slower (§4.4 sets
  the B3 budget accordingly — the C numbers are the floor, not the promise).
- Round-trip: **sampled 23/23 chunks byte-exact** (every-257th chunk + first/last/largest per
  type), then **exhaustive 3,989/3,989 byte-exact** in the follow-up pass
  (`decompress(compress(x)) == x` for every non-END chunk). 0 compressed bodies began with the
  ZSTD magic `28 b5 2f fd`.
- Fallback chunks are numerous (42.5% of non-END chunks) but trivial in bytes: 1,060 chunks are
  <32 B and 1,557 are 32–255 B (126,749 B combined, 0.2% of the file). Size lives in a few
  hundred large columns: 983 chunks ≥1 KiB hold 58,702,344 B (99.3%).

### 2.3 Where the bytes are (largest chunks, default mode)

| Chunk | Payload | Compressed | Ratio |
|---|---:|---:|---:|
| PROP ModuleScript/​`Source` (0x01) | 19,547,120 | 3,088,206 | 0.1580 |
| PROP LocalScript/​`Source` (0x01) | 4,806,307 | 911,470 | 0.1896 |
| PROP ModuleScript/​`ScriptGuid` (0x01) | 1,884,021 | 1,710,121 | 0.9077 |
| PROP ModuleScript/​`Name` (0x01) | 1,069,739 | 397,465 | 0.3716 |
| PROP ModuleScript/​`HistoryId` + `UniqueId` (0x1f) | 717,762 / 717,761 | 2,844 / 2,843 | **0.0040** |
| PRNT | 1,225,933 | 210,145 | 0.1714 |

The extreme ratios are structural, not luck: byte-interleaved zero/default columns
(`UniqueId`/`HistoryId` — cf. A4's "7.17% of the file is zeros" in the baseline audit) and
repeated-default columns compress to ~0.4–3%, while genuinely entropic columns
(`ScriptGuid` random strings, 0.91) barely compress — hence the fallback rule matters, and
hence **84% is this file's number, not a universal promise**. For chunks ≥1 KiB the ratio
distribution is min 0.0040 / p25 0.0084 / median 0.0280 / p75 0.1369 / max 0.9979, with **zero**
chunks ≥1 KiB at ratio ≥1.

### 2.4 High-compression headroom (reference only, not the design target)

| Mode | Total B | Ratio | Wall | vs default |
|---|---:|---:|---:|---:|
| default | 9,465,574 | 0.1601 | 0.25 s | — |
| high_compression level 3 | 7,131,619 | 0.1206 | 1.33 s | −2.33 MB, ~5× time |
| high_compression level 9 | 6,815,338 | 0.1153 | 3.87 s | −2.65 MB, ~15× time |

Extra `high_compression` passes buy ≤2.7 MB more on this file at 5–15× encoder time. The design
targets **default-equivalent** output (§4); HC is a possible later host option, not v-next scope.

Caveats: (a) python-lz4's C encoder ≠ a future TS encoder byte-for-byte — any conforming LZ4
block encoder is spec-valid, sizes will drift a few % (§8 B3 targets carry margin for this);
(b) ratios are dominated by this place's zero/default columns (§2.3).

## 3. Decision: host post-processor (primary) vs loader-side `lz4compress`

| Dimension | Loader-side (compress in client per chunk) | Host post-processor (recompress on retrieve) |
|---|---|---|
| **Transport size** | Saves bytes everywhere, incl. the §5.6 chunk-job fallback transport | FS transport (primary, serializer-design §5.1) is same-machine local disk — the 59 MB write + retrieve read are already local; saving 49.6 MB there is ~tens of ms of SSD time. Stored artifact is the same 9.5 MB either way. Only the *fallback* job-chunk transport still carries uncompressed bytes — acceptable: it is fallback-only by design (§5) |
| **CPU placement** | Burns the fragile resource: the game client's yielding threads. B3 already demonstrated a mid-export stall + silent client detach at this scale (`fidelity-live-verification.md`); adding an encoder to that thread — worst case the pure-Luau polyfill (below) — is the risk to avoid. Host CPU is idle during export | Recompression runs on the host after/while retrieving: measured C-encoder cost 0.25 s per 59 MB; even a 20× slower TS encoder is seconds, off the client's critical path, with no heartbeat/session risk |
| **Encoder correctness / variance** | Depends on which executor: native `lz4compress` signatures and formats vary (frame vs raw block, size prefixes), and scan-presence **cannot distinguish native C from our pure-Luau polyfill** — `prob
 — `probe.lz4_roundtrip` (`src/probe/probes.ts:326`) passes on a 17-byte sample for *either* implementation. Our own polyfill (`roblox/polyfills.lua:67-69,519`) is a correct raw-block encoder but a yield-free byte-at-a-time Luau loop — on a 19.5 MB chunk it would block the thread doing the compressing | One deterministic TS encoder for every executor; verifiable offline with golden vectors (§7) before any live run; executor-engine artifacts that arrive pre-compressed pass through untouched (§4.3) |
| **Studio acceptance risk** | Identical file bytes either way *if* the encoder emits raw LZ4 blocks — but loader-side, a framed/size-prefixed executor variant would silently produce Studio-rejected chunks, executor by executor | Same framing risk in principle, but the single host encoder is proven once, offline (§2 method, §8 B3), and its output is identical for every client. Neither route changes `END` (never compressed), so R5 tail validation is unaffected either way |
| **Loader size / 200-local cap** | Serializer wrapper is small, but the loader main chunk already fights Luau's 200-locals-per-chunk cap via consolidated table locals (`roblox/loader.lua:5229,7920,11366`); every new name/slot is spent there, and compression also breaks streamed-column framing (§6) | Zero loader changes: no locals, no scan-catalog or probe changes, no wire-protocol bump (artifact-internal format only, D10 preserved), and the existing static pin asserting loader `compLen=0` framing stays *correct* |
| **Effect on export itself** | Export wall time grows by encoder time *in the client*, on the path that already stalled in B3 | Export is byte-identical to v1; all new cost lands in retrieve, which is host-paced and restartable from the same source file |

**Pick: host post-processor, integrated into retrieve (§4).** The deciding factors are CPU
placement (client = fragile, host = idle) and determinism (one testable encoder vs per-executor
variance that the current probe cannot even distinguish from the slow polyfill). Transport size —
loader-side's one genuine advantage — is worth ~50 MB of local-disk time under the primary FS
transport, and only matters for the fallback job-chunk transport, which is explicitly not the
primary path. Loader-side is documented in §6 with revisit conditions, not deleted from consideration.

## 4. Design — host recompressor in `saveinstance_retrieve`

### 4.1 Per-chunk transform (normative)

Input is a complete binary artifact (32-byte header copied verbatim; header counts describe
*decompressed* content and do not change). For each chunk in file order, with header fields
`(name, compLen, uncompLen)`:

```
if name == "END":                  emit header+body verbatim        # never compressed
elif uncompLen == 0:               emit header (compLen=0) + no body
else:
    data = chunk body              # source compLen must be 0 here (§4.3 passthrough otherwise)
    comp = lz4BlockEncode(data)    # raw block, no frame, no size prefix
    if len(comp) < uncompLen and comp[0:4] != 28 b5 2f fd
       and lz4BlockDecode(comp, uncompLen) == data:    # per-chunk verify (§4.4)
        emit (name, compLen=len(comp), uncompLen, 0) + comp
    else:
        emit (name, compLen=0, uncompLen, 0) + data    # incompressible / collision / verify-fail
        fallbackChunks++
```

Reserved field stays 0. Chunk order, names, and counts are unchanged. A decode-verify failure
falls back to uncompressed for that chunk and increments `compression.verifyFailures` — a bad
chunk can never poison the artifact, because the fallback is always available in memory.

### 4.2 Placement in retrieve

`compression: "none" | "lz4"` is a new `saveinstance_retrieve` option, **default `"none"` in
phase 1** (§8 flips the default only after the B3 Studio gate). When `lz4` is requested *and*
the artifact qualifies (§4.3), retrieve uses a chunk-aligned copy path instead of the generic
1 MiB stream-copy: (1) **pre-walk validation** — stream the source once reading only headers
(16 B per chunk, bodies skipped), requiring reserved=0, every body in-bounds, mixed-mode
detected (§4.3), and a final `END` chunk ending exactly at EOF; on any failure, do not start
the compressed write at all (fall through to the existing copy path / existing typed errors);
(2) **chunk-aligned copy** — per chunk: read body (peak extra memory = largest chunk, 19.5 MB
in §2, bounded by the `maxBytes` source cap), transform per §4.1, append to VFS via the existing
binary-safe `appendBuffer`, hashing *stored* bytes as today. `maxBytes` is checked against the
**source** size before compression starts (the cap bounds work/memory, not just stored size —
documented in the tool description) and against cumulative stored bytes during the copy.
### 4.3 Qualification / passthrough matrix

| Source artifact | Behaviour with `compression:"lz4"` |
|---|---|
| Binary, complete to `END`, all chunks `compLen==0` | Recompress per §4.1; result `compression.mode:"lz4"` |
| Binary, any chunk `compLen!=0` (executor-engine output, unknown encoder) | **Passthrough whole file unmodified**; `mode:"passthrough_precompressed"` (host must not stack/re-encode foreign LZ4/ZSTD) |
| Binary, no `END` at EOF, truncated body, or `.partial` name | Existing semantics unchanged: typed `io/incomplete_artifact` unless `allowPartial:true`; `mode:"skipped_partial"` on the stored copy |
| XML or unknown format | Existing copy; `mode:"none"` |

### 4.4 Codec implementation (host, no new dependency planned)

`package.json` today depends only on the MCP SDK + zod; Node has no built-in LZ4. Plan: a small
pure-TS LZ4 **block encoder + decoder** module on the host (`src/host/lz4.ts` — implementer's
path choice), written from the LZ4 block format (token/literal-run/match-offset sequences),
bounded decoder (output cap = `uncompLen`, offset in `[1, produced]`, input consumed exactly,
trailing bytes rejected). Encoder quality bar is "valid raw block, default-class ratio", **not**
byte-parity with python-lz4. Golden vectors: small inputs (`""`, 1 byte, `"hello hello hello"`,
a 4 KiB zero run, a pseudo-random incompressible buffer) with expected outputs generated by
python-lz4 4.4.5 during implementation and committed as hex in tests, plus the §2 totals as a
bench target. If the TS encoder misses the §8 time budget, the fallback decision (vetted native
dependency, with licence/pin review per §8.2-style attribution) is escalated to the coordinator —
it is not silently taken. Decompression exists host-side only for verify (§4.1) and tests (§7);
no new MCP tool, no loader codec.

Result fields (additive, retrieve result): `compression:{mode, algo:"lz4-block", bytesIn,
bytesOut, chunks, chunksCompressed, chunksUncompressedFallback, verifyFailures}`. Existing
`size`/`sha256` keep their R3 meaning (over *stored* bytes — now the compressed bytes);
`bytesIn` is the source/export size so correlation with the export record (whose `sizeBytes`
describes the loader's uncompressed write) stays checkable. `checkArtifactComplete` (R5) needs
**no change**: `END` is never compressed (§1), so the final-25-bytes tail is identical in both
modes — add a unit case proving a compressed fixture still returns `complete:true`.

## 5. What does not change

- Loader serializer, framing pin (`siU32LE(0)`), scan catalog, probes: untouched. Loader output
  remains valid v1 uncompressed binary — a compressed artifact is recommendable, never required.
- Wire protocol `"14"` (D10): no bump; this is artifact-file content decided host-side.
- Tool surface: one new *option* on `saveinstance_retrieve`, no new tool (registry pins unchanged;
  the implementer updates the tool description + option validation).

## 6. Loader-side alternative (rejected for now; revisit conditions)

If ever revived, the shape would be: in `siEmitChunk` (`roblox/loader.lua:10001-10008`), resolve
the scan-gated compress fn (`gate()` semantics; `lz4compress` is in the loader catalog at
`:1596`, plus `crypt.lz4compress` per `capabilities.json`, round-trip-proven today only by
`probe.lz4_roundtrip` on 17 bytes), `pcall` it per chunk, apply the same
strictly-smaller + ZSTD-guard + never-`END` rule, fall back uncompressed on any error/absence.
Three blockers today: (1) streamed columns emit header-first with a known total length
(`siEmitChunkHeader`, `:10012-10015`) — compression forces buffering the whole chunk (19.5 MB
worst case here) plus its compressed copy before first byte, breaking bounded-slice emission;
(2) presence ≠ native (polyfill hazard, §3) and ≠ raw-block format (framed executor variants
exist in the wild conceptually — unverified either way today); (3) the 200-local main-chunk
budget. **Revisit only if** a B3-style probe proves, on the target executor: native (C-speed)
`lz4compress`, raw-block-compatible output (host-decodable known vector), and per-chunk blocked
time acceptable on the largest column — and a transport emerges where those bytes cross a
network. Until then: do not implement.

## 7. Walker / independent-parser updates needed (tools test)

`test/saveinstance-tools.test.ts` is the independent spec parser: its `chunk()` fixture helper
always writes `compLen=0` (`:85-89`) and `parseSpecBinary` hard-fails any `compLen!=0`
(`:219`, "compressed chunks are not the v1 uncompressed form"). Updates, keeping the parser
independent of the production encoder:

1. In the walk loop: `bodyLen = compLen==0 ? uncompLen : compLen`; body = next `bodyLen` bytes.
   If `compLen!=0`: assert `name!=="END"`; if body starts `28 b5 2f fd` fail with a labelled
   `unsupported_zstd` (fixtures never emit ZSTD); else `data = lz4BlockDecode(body, uncompLen)`
   using a **test-local decoder** and assert decoded length `== uncompLen` (truncation/overrun →
   `SpecParseError`). Continue all existing per-type parsing on `data`.
2. Fixtures: add a compressed variant whose chunk bodies are **golden hex generated by
   python-lz4** (compress the existing spec-fixture payloads offline; commit hex + generator
   note) — never call the production encoder to build the fixture under test. Cases:
   (a) mixed file (one PROP compressed, INST/PRNT uncompressed, END plain) parses to a
   `ParsedFile` deep-equal to the uncompressed fixture's; (b) an incompressible chunk stored
   uncompressed (fallback) parses identically; (c) truncated LZ4 body and output-overrun body
   each raise `SpecParseError`.
3. The B3/validation walkers (scratch `rbxl-walk` scripts derived from the A4/B3 walkers) get
   the same `compLen` branch before per-type parsing and report per-type compressed/uncompressed
   counts, so before/after tables can show the mode mix.
4. **Do not touch** `test/saveinstance-loader.test.ts`'s uncompressed-framing pin
   (`siU32LE(0) .. siU32LE(#data)`, `:129-138`): under this design the loader still emits
   uncompressed — the pin remains correct and is now load-bearing evidence for §5.

## 8. B3 live measurement protocol (future cell — not done here)

Prerequisites: §4 implemented behind `compression:"lz4"` (default still `"none"`), §7 walker
dual-mode, golden-vector tests green. One executor client; the coordinator owns the Studio check.

**Small root (codec correctness).** Export a small model root (single `Part` + a nested
`Folder`/`Attachment` hierarchy, the F1/F2 shape) with `engine:"builtin"`, then retrieve the
*same* source file twice — `compression:"none"` and `compression:"lz4"` (same-export dual
retrieve eliminates live-place drift). Pass iff: both files open in Studio with no repair prompt
(classes/CFrame/Size/Color match); dual-mode walker shows equal chunk counts/names/`END` at EOF;
every compressed chunk decompresses byte-equal to the corresponding uncompressed chunk; stored
size `lz4 <= none`; added retrieve wall time ≤ 2 s.

**Full root (size/time at scale).** One `root:"game"` export dispatch (never re-dispatched on
shim timeout — poll `/log` progress per the B3 lesson), then the same dual retrieve.
Targets, anchored to §2's prediction for this class of place (~59 MB → ~9.5 MB):

| Measure | Target | Source of target |
|---|---|---|
| Stored size, full place | **≤ 10.5 MiB** for a source within ±10% of 59,112,285 B (i.e. ≤ ~10% over the 9,465,574 B python-default prediction; ≥79% saving) | §2.2 + TS-encoder variance margin |
| Recompress phase time | ≤ 10 s per 59 MiB source (≤0.17 s/MiB), reported as MiB/s | C floor was 0.25 s; budget is for a pure-TS encoder |
| Retrieve total | ≤ export elapsed + 10 s | compression must not dominate the operation |
| Round-trip | **100% of chunks** decompress byte-equal to the `none` retrieve (exhaustive, not sampled — B3 is the verification run) | §2.2 exhaustive result |
| Cross-read | Compressed file parses with an MIT reader (F7: `rbx_binary`) — referents resolve, PROP counts == INST counts, `END` present | serializer-design §1.3 F7 |
| Studio | Opens with no repair prompt; Studio version + result recorded | §1.3 gate |

Any Studio repair/rejection ⇒ default stays `"none"`, file as a bug, no flip. **Phase 2** (only
after both roots pass): flip retrieve default to `"lz4"` for binary artifacts — a config-level
change recorded in the result (`compression.mode`), reversible per call with `"none"`.

## 9. Risks / open gates

1. **Studio tolerance for non-Roblox LZ4 blocks** is spec-supported (Studio's own files use
   LZ4/ZSTD chunks, MIT §1) but *our encoder's* output is unverified until B3-small opens in
   Studio. This is the phase-2 gate, not a reason to prefer loader-side (identical bytes risk).
2. **TS encoder speed** unknown until implemented; §8 budget decides TS-vs-vetted-dependency (§4.4).
3. **Place-specific ratios:** 84% saving is driven by zero/default columns (§2.3); a place of
   incompressible columns will sit near the fallback floor (~1.0). Report per-place, never quote 84% generically.
4. **Largest-chunk memory** (host holds one chunk body + compressed copy): bounded by `maxBytes`;
   19.5 MB here. A future >256 MiB single column would need sub-chunk streaming — out of scope.
5. **ZSTD** is deliberately unsupported (§1): walkers label it, encoder never emits it, and the
   magic-collision guard (§4.1) keeps LZ4 bodies unambiguous.

## Bugs found

- **`probe.lz4_roundtrip` cannot distinguish native from polyfill LZ4** (`src/probe/probes.ts:326-336`):
  the scan catalog lists `lz4compress` (loader `:1596`), but `roblox/polyfills.lua:1321-1323`
  installs the pure-Luau implementation whenever the executor's is absent — a 17-byte round-trip
  passes for both. Any future loader-side design built on "scan-proven ⇒ fast native" would be
  built on this ambiguity (§3, §6).
- **Polyfill `lz4CompressImpl` never yields** (`roblox/polyfills.lua:519-567`): one call over a
  multi-MB chunk blocks its thread for the whole encode. Recorded as a loader-side hazard, not
  fixed here (docs-only cell).
- **Test walker hard-rejects compressed chunks by design** (`test/saveinstance-tools.test.ts:219`)
  and the loader static pin asserts `compLen=0` framing — both are correct for frozen v1; §7
  lists the exact parser change needed, and §5 explains why the loader pin must *not* change.
- **No LZ4 anything on the host today:** no npm dependency, no codec module (`package.json`
  deps = SDK + zod) — §4.4 is written against that fact rather than assuming a library.

## Did not work well

- First `write` of this doc was truncated mid-§3 by the tool layer (10,056 B landed, tail marker
  in-file); recovered by appending the remainder in smaller edits and re-verifying headings.
  Recorded so the next worker chunks long writes proactively.
- python-lz4's `fast` mode produced byte-identical sizes to `default` on every chunk — the two
  modes bought no information; the useful contrast was `high_compression` (§2.4), measured in a
  second pass. A signature probe (`inspect.signature` on the builtin) also failed; `help()` worked.
- My first measurement script re-compressed all chunks a second time just to scan for ZSTD-magic
  collisions (wasted ~0.2 s — trivial, but sloppy); the exhaustive round-trip pass in script 2 is
  the result to cite.

## Wishes

- The dual-mode walker committed under `scripts/` (parameterized by path), per A4's earlier wish —
  B3 (§8) should be one command against both mode files, not Temp scratch archaeology.
- Golden LZ4 vectors from §2's file (e.g. the 19.5 MB-string column's first 64 KiB slice, and the
  `ScriptGuid` incompressible chunk) committed as test fixtures with the python-lz4 generator
  recipe recorded, so encoder quality regressions are caught without a live client.
- A B3 slot with Studio owned by the coordinator to run §8 small+full in one session; the
  same-export dual-retrieve trick makes it a single export dispatch.
- If loader-side compression is ever revisited: a probe that reports *native vs polyfill*
  (e.g. closure-kind check) alongside round-trip, so `gate()` decisions stop guessing.
