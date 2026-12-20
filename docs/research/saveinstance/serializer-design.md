# saveinstance serializer — design contract (FROZEN v1)

- **Cell:** `roblox-mcp-8bybl8-mxvmubi35pc` · **Epic:** `roblox-mcp-8bybl8-mxvmubgi2fc` · **Coordinator:** RedMountain
- **Branch context:** `swarm/blade-ball-research` (design doc only; no tracked edits, no switch)
- **Inputs read in full:** `docs/research/saveinstance/github-survey.md` (GoldHawk, 2026-12-20) and
  `docs/research/saveinstance/current-state-audit.md` (cell `…mxvmubhp0yd`, baseline `6e89038`).
  Spot-checked against the live tree for this freeze: `src/bridge.ts` (protocol `"14"`, `MAX_BODY` 64 MiB,
  default job timeout 30 s, one-shot `submitJob` settle), `roblox/loader.lua`
  (8,853 lines / 355,502 B; `PROTOCOL_VERSION = "14"`; handlers run in `task.spawn` threads, max 4 in flight;
  `writefile`/`appendfile`/`makefolder`/`decompile`/`getscriptbytecode`/`gethiddenproperty` in scan catalog;
  `getproperties`/`getspecialinfo` **absent** from catalog; `EXPLORER_MAX_PROPS = 200`, `PER_JOB_LOG_CAP = 200`),
  `src/host/saveinstanceRetrieve.ts` + `src/host/vfs.ts` (5 MiB retrieve cap, 10 MiB default VFS cap, UTF-8 text path).
- **Spec sources (MIT, §8):** `rojo-rbx/rbx-dom` `docs/binary.md`, `docs/xml.md`, `rbx_dom_lua/src/database.json`,
  `patches/*.yml`. Format facts below (chunk names, type IDs, referent accumulation, PRNT ordering, uncompressed-chunk
  framing) are taken from that MIT spec, not from any AGPL implementation.
- **Status:** decisions in §1–§8 are **frozen for the implementation subtasks**. Change = new cell + coordinator
  sign-off; implementers must not silently re-decide them. Anything marked *open* is a validation gate, not a choice.

Normative language: **MUST/SHOULD/MAY** follow RFC 2119. "Scan-gated" means the name was proven present by the
loader's cached capability scan (`gate()` semantics, audit §2); a serializer path MUST NOT call an executor global
that the scan has not proved. API *names* are facts and may be used; no AGPL code, tables, or comments may be copied
(survey §7 non-negotiables).

## Decision summary

| # | Decision (one line) | § |
|---|---|---|
| D1 | Primary format: **binary `.rbxl`/`.rbxm`**, uncompressed chunks v1; XML `.rbxlx`/`.rbxmx` is diagnostic/fallback mode only | §1 |
| D2 | Property source (primary): **vendored compact subset generated from MIT rbx-dom DB + patches**, embedded in loader as a generated chunk (≤80 KiB gate). Runtime `getproperties`/`getspecialinfo` merge is a scan-gated *supplement* only | §2 |
| D3 | Coverage is tiered (Tier 0 core types/classes ship v1; Tier 1 next; Tier 2 deferred-but-reported). Unsupported props are counted, never abort the export | §2 |
| D4 | Engine fallback chain: built-in serializer → executor `saveinstance()` (scan-gated) → typed failure + histogram | §3 |
| D5 | Scripts: decompile only where scan-proven; server/absent scripts get an honest placeholder + counts; **no remote-decompiler egress, ever, in v1**; bytecode storage opt-in, default off | §4 |
| D6 | Transport (primary): loader writes slices directly to executor FS (`writefile` + `appendfile` to a `.partial` staging name); chunked job results to host assembly is the fallback transport only | §5 |
| D7 | Progress rides the **existing bridge `/log`** endpoint as structured JSON messages; no new endpoint | §5, §7 |
| D8 | Caps default: `maxInstances=200000`, `maxBytes=256 MiB`, `timeBudgetMs=600000`; typed taxonomy `too_large/timeout/invalid_argument/not_found/io` on both export and retrieve | §5, §6 |
| D9 | Retrieve MUST be binary-safe (no UTF-8 decode/re-encode), streamed, hashed over **stored** bytes, and correlated by `exportId`/exact path — newest-mtime guessing is legacy-only and labelled | §6 |
| D10 | **No wire-protocol bump.** `BRIDGE_PROTOCOL_VERSION` and loader `PROTOCOL_VERSION` stay `"14"` in v1 | §7 |
| D11 | Tool surface reuses `saveinstance_export`/`saveinstance_retrieve` (no new MCP tools): registered stays **139**, win32 listed **75→76**, gated **64→63** (tool becomes ungated pure-Luau; pins updated deliberately) | §7 |
| D12 | Licence: clean-room from AGPL USSI-lineage ideas; every MIT reuse listed in §8 with pinned commit + attribution duties in a new `attribution.md` | §8 |

Non-goals for v1 (explicit): `StreamingEnabled` zone collection (survey §7 #10 — only client-held instances are
exported, and the result must say so), terrain/union voxel fidelity (§2 Tier 2), compressed chunks, attributes
serialization in binary (§2), remote decompilation, any new bridge endpoint.

---

## 1. Format — D1

### 1.1 Primary: binary, per rbx-dom `docs/binary.md`

- Root is `game` (DataModel) or a path resolving to the DataModel ⇒ place file `.rbxl`.
  Root is any other `Instance` ⇒ model file `.rbxm`. (Mirrors the survey's USSI naming observation, survey §2.2,
  implemented clean-room from the format spec.)
- File layout (facts from the MIT spec, implementation must follow it exactly):
  32-byte header (`<roblox!` + 6 signature bytes, `u16` version 0, `i32` class count, `i32` instance count,
  8 reserved zero bytes), then chunks in order: 0–1× `META`, 0–1× `SSTR`, 1× `INST` per class, 1× `PROP` per
  (class, property), exactly 1× `PRNT`, exactly 1× `END`.
- Each chunk: 4-byte name, `u32` compressed length, `u32` uncompressed length, 4 reserved zero bytes, then data.
- **Compression (v1): none.** `Compressed Length = 0` on every chunk (spec-legal uncompressed form); `END` is
  never compressed in any mode. Rationale: no LZ4/ZSTD encoder is guaranteed by executors (`lz4compress` exists
  in the scan catalog but presence varies); an uncompressed file is valid Studio input, and the FS-slice transport
  (§5) removes the size pressure that would otherwise force compression. Optional LZ4 chunks are a post-v1 flag,
  scan-gated, and MUST NOT be emitted by v1 code.
- Referents: serializer assigns each instance a global integer referent before writing any chunk (see §5.3 two-pass
  rule). Arrays of referents are stored as accumulated deltas of transformed `i32` (transform: `x≥0 → 2x`,
  `x<0 → 2|x|−1`; byte-interleave per spec). Null referent is `-1` (unset Referent properties and root parents in
  `PRNT`). Class IDs are unique and assigned monotonically from 0 in first-appearance order.
- `INST`: one per class with class name, object-format byte (`1` service / `0` regular), instance count, referent
  array in the order that class's instances were enumerated; service form appends one `0x01` marker per instance.
  The generated DB subset (§2) carries each class's `service` flag; if a class is absent from the subset the loader
  MUST treat it as regular and count it in `skipped.unknownClass`.
- `PROP` invariant (spec-mandated, correctness-critical): **every instance of a class carries a value for every
  property emitted for that class.** Loader reads each (instance, property) under `pcall`; on failure it substitutes
  the class default captured from the first successful read of that property, else the type zero value (§2.2),
  and increments `skipped.propReadFailed`. A `PROP` chunk with a different value count than its `INST` is a
  serializer bug; the writer MUST assert equality before flushing (fail `code:"io"`, reason `prop_count_mismatch`).
- `PRNT`: exactly one, version 0, child/parent referent arrays paired by position, written in **depth-first
  post-order** (children before ancestors, sibling order preserved) per the MIT spec's Studio-compatibility note.
  Root(s) get parent `-1`.
- `META`: omission is spec-legal (0–1 chunks). Decision: **omit `META` in v1** unless fixture F5 proves Studio needs it, in which case emit the single `ExplicitAutoJoints=false` entry and amend this bullet.
- `SSTR`/SharedString: dedupe by exact string in an in-loader table. The 16-byte hash field is **not used by Studio
  on load** (spec fact); v1 writes MD5 when `crypt.hash` is scan-proven to support it, otherwise 16 zero bytes —
  recorded as deviation `sstrHash:"md5"|"zero"` in the result. Gate §1.3/F6 decides whether zero-hash is shippable.

### 1.2 XML mode: diagnostic/fallback (justified, not co-primary)

`format:"xml"` emits `.rbxlx` (place root) / `.rbxmx` (model root) per rbx-dom `docs/xml.md` (MIT): `<roblox version="4">`
root, `<Item class="…" referent="RBX<n>">` per instance (clean-room referent scheme: `"RBX"` + sequential integer,
unique per file), `<Properties>` per item, `<SharedStrings>` block, closing `</roblox>`.
Justification for keeping it: (a) human-diffable output when Studio rejects a binary file — the fastest diagnosis
path for property/type bugs; (b) it is the only v1 format that can carry attributes readably; (c) today's retrieve
path already handles text correctly (audit Gap 6), so XML is the safe fallback while binary retrieve is being fixed.
XML MUST still be Studio-openable (§1.3 gates apply to both formats). XML is never the default.

### 1.3 Studio-openability validation (acceptance gate, not a claim)

No v1 serializer ships on unit tests alone. The implementation subtask MUST record pass/fail per fixture in
`docs/research/saveinstance/validation.md` (new file, implementation subtask owns it):

- **F1** single `Part` model (binary + XML): opens in Studio, inserted model matches (class, `CFrame`, `Size`, `Color`).
- **F2** hierarchy: nested `Folder`/`Part`/`Attachment` with `Referent` prop (`ObjectValue`) set and unset (`-1`).
- **F3** GUI: `ScreenGui`→`Frame`→`TextLabel` with `UDim2`, `Font`, `Text`.
- **F4** script instances: client `LocalScript` decompiled; server `Script` placeholder (§4); Studio opens file
  without repair prompts.
- **F5** place file: multi-service `.rbxl` with ≥5 services, ≥2 classes sharing properties (PROP count invariant).
- **F6** SharedString zero-hash deviation: file with ≥2 identical `SharedString` values opens in Studio with the
  zero-hash entries; if Studio rejects/repairs, MD5 becomes a Tier-0 blocker (§1.1) and the decision is revisited.
- **F7** MIT cross-read: every fixture file also parses with an MIT reader (`rbx_binary` tests via rbx-dom, or
  `pyrxbm`/`Roblox-File-Format` — §8) — referents all resolve, PROP counts match INST counts, `END` present.
- **F8** large place: ≥150k-descendant synthetic tree (generated `Folder`/`Part` grid in a private place or via
  loader-side fixture script) completes within caps with progress emitted (§5).

Manual Studio opening is part of the gate for F1–F6 (record Studio version + result per fixture). Automated parsing
(F7) is necessary but not sufficient — this mirrors survey §8 ("verified against Studio round-trips, not against a
reference implementation's reputation").

---

## 2. Property matrix — D2, D3

### 2.1 Source decision: vendored generated subset (primary), runtime merge (supplement only)

**Primary:** a compact subset generated at build/dev time from the MIT sources — rbx-dom
`rbx_dom_lua/src/database.json` filtered by the serialization rule, patched by rbx-dom `patches/*.yml` — emitted by
a checked-in generator (`scripts/gen-saveinstance-db.mjs`) as a generated Luau chunk appended to the loader between
marker comments, plus the JSON it was generated from under `src/serializer/property-db.json` for host-side tests.
This is the survey's §7 #3/#4 recommendation ("clean-room the rule; source the data from an MIT DB") and avoids
runtime-fetching the unlicensed Client-Tracker dump (survey §4, §6), which MUST NOT be vendored or fetched (§8).

Why not runtime `getproperties`/`getspecialinfo` merge as primary (the USSI pattern, survey §2.3):
1. **Absent today:** neither name is in the loader scan catalog (verified §0) — making them primary would gate the
   whole serializer on two executor extras most executors may not expose. The built-in engine MUST work with zero
   executor extras beyond FS writes.
2. **Wrong data shape:** runtime enumeration yields script-visible names with no binary type IDs and no
   `CanSave && CanLoad` truth; overlaps like `Color/Color3/Color3uint8` or `Humanoid.Health`/`Health_XML`
   (survey §2.3) cannot be resolved from `typeof` alone. The binary writer needs (serial name, type ID) per property.
3. **Cost at scale:** per-instance executor calls across ~156k instances inside a yielding slicer (§5) is the
   slowest possible design; schema-per-class is read once per class, values per instance.

**Supplement (scan-gated only):** if a future catalog addition proves `getproperties`/`getspecialinfo`, the loader
MAY use them to (a) discover extra property names (reported as `propsDiscoveredExtra`, serialized only if the DB
subset also has a (name→type) mapping), and (b) feed the hidden-property read path below. They MUST NOT override
the DB's serial name or type ID. Adding catalog names/probes is the loader subtask's job under the repo's probe
rules (presence tier = `typeof` reads only); until then this supplement simply stays off.

**Size / cap impact (quantified):** loader is 355,502 B today. Generated-chunk budget: **≤80 KiB** (≤ ~22% growth),
measured and reported by the generator; if the Tier 0+1 subset exceeds it, Tier 1 entries are trimmed (never Tier 0).
Encoding is compact: per class `{name, service, {{serialName, typeId, readName}, …}}` with interned strings, e.g.
`{"BasePart",0,{{"Color","1a","Color3uint8"},…}}` (type IDs as hex strings, converted at load). Two existing
200-caps are explicitly **not** inherited: `EXPLORER_MAX_PROPS=200` bounds the explorer tool's per-instance payload,
not the serializer (which reads the DB schema directly — generator MUST warn if any class exceeds 200 properties,
which would indicate a generation bug); `PER_JOB_LOG_CAP=200` bounds retained per-job logs, so progress (§5.4) is
throttled to ≤1 message per slice with a 250 ms floor.

### 2.2 Filtering rule and alias patches

Generation rule (clean-room statement of a format fact, survey §2.3): include a property iff the DB says it is
serializable on both save and load (`CanSave && CanLoad` in dump terminology); the serial (PROP) name and binary
type ID come from the MIT DB/patches, not from the Lua-visible name when they differ. Hand-owned alias/read patches
(ours, minimal, fixture-tested) — initial frozen list:

| Patch | Rule | Source of fact |
|---|---|---|
| `BasePart.Color3uint8` | read Lua prop `Color3uint8`, write PROP name `"Color"`, type `0x1a` | survey §2.3 |
| `Humanoid.Health` family | serialize only the DB-marked serializable member (the `*_XML` net-name where the DB says so); never emit both | survey §2.3 |
| `…Color` overlaps | emit exactly the one member the DB marks serializable for the class; others dropped at generation | survey §2.3 |

Hidden/NotScriptable values: read via `gethiddenproperty` **only** when scan-proven (already used this way elsewhere
in the loader, e.g. the round2 gated path), per-instance under `pcall`, and only for properties the DB subset marks
`hidden:true`. `sethiddenproperty` MUST NOT be used by the serializer (read-only exporter). Every hidden-read
failure increments `skipped.hiddenReadFailed` and falls back to the class default/zero — never aborts.

### 2.3 Tiered coverage matrix

Class coverage is by *hierarchy entry points* — a DB class is in a tier if its ancestor chain is; values are read
per concrete instance. Type IDs are spec facts (MIT `binary.md` data-type table).

**Tier 0 — v1 MUST (core types + core classes):**
Types: `String 0x01`, `Bool 0x02`, `Int32 0x03`, `Float32 0x04`, `Float64 0x05`, `UDim 0x06`, `UDim2 0x07`,
`BrickColor 0x0B`, `Color3 0x0C`, `Vector2 0x0D`, `Vector3 0x0E`, `CFrame 0x10`, `Enum 0x12`, `Referent 0x13`,
`Vector3int16 0x14`, `NumberSequence 0x15`, `ColorSequence 0x16`, `NumberRange 0x17`, `Rect 0x18`,
`PhysicalProperties 0x19`, `Color3uint8 0x1A`, `Int64 0x1B`, `SharedString 0x1C`.
Classes (entry points): `Instance` name/attributes-excluded core, `Folder`, `BasePart` (+ `Part`, `MeshPart`,
`UnionOperation` shell), `Attachment`, `Camera`, `Decal`, `Texture`, `GuiObject` subtree (`ScreenGui`, `Frame`,
`TextLabel`, `ImageLabel`, `TextButton`, `ScrollingFrame`), `Lighting`, `Script`/`LocalScript`/`ModuleScript`
(`Source` via §4), `ObjectValue` & value-objects (`StringValue`, `IntValue`, `BoolValue`, `CFrameValue`, …),
`Humanoid`, `Sound`, point/spot/surface lights, `Sky`, `Atmosphere`, `Weld`/`WeldConstraint`/`Motor6D`, `Team`.
`CFrame` v1 encoding: always the full-matrix form (ID `0x00` + 9 floats + position) — spec-valid, no
24-case optimization (deferred; it is a size optimization, not a correctness one).
Type zero values (for the PROP invariant): strings `""`, numbers `0`, bool `false`, `UDim/UDim2` zeros,
`Color3` `(0,0,0)`, vectors zero, `CFrame` identity, sequences empty (keypoint count 0), `Referent` `-1`,
`PhysicalProperties` flag `0x00`, `SharedString` index of `""`.

**Tier 1 — v1 SHOULD (same release if budget allows, else first follow-up):**
Types: `Ray 0x08`, `Faces 0x09`, `Axes 0x0A`, `OptionalCoordinateFrame 0x1E`, `UniqueId 0x1F`, `Font 0x20`,
`Content 0x22` (URI forms only), `Bytecode 0x1D` (§4 opt-in only).
Classes: remaining GUI (`UIGradient`, `UIStroke`, `TextBox`…), `PostEffect` subtree (`BlurEffect`…),
`ParticleEmitter`, `Fire`/`Smoke`/`Sparkles`, `Beam`/`Trail`, `AnimationTrack`-adjacent holders, `Workspace`
globals (`Gravity` etc. on the service instance), `CollectionService` tags as report-only counts.

**Tier 2 — deferred, MUST be reported not faked:** `Terrain` voxel grids (`SmoothGrid`/`PhysicsGrid`,
`AssetContentMap 0x23`), union `MeshData2`/`ChildData2` hidden blobs, CSG repair, `Content` Object/external refs,
binary `Attributes` payload. Handling: emit the instance with Tier 0/1 properties only, increment
`skipped.tier2Deferred.<kind>`. Attributes (all tiers): binary attributes are Tier 2; XML mode SHOULD emit readable
`<Attributes>`; either way `skipped.attributes` counts instances whose attributes were not serialized. Silent loss
is forbidden — every omission lands in the report counts.

Per-property failure policy (all tiers): `pcall` each read; unsupported *value* runtime type for the DB type ID
counts `skipped.typeMismatch` and uses the type zero. The export never aborts for a single property/instance.

---

## 3. Fallback chain — D4

```
attempts = []
1. engine="builtin" (or "auto"): pure-Luau serializer (§1,§2,§4,§5)
     ├─ ok ──────────────────────────────────────────────► success{engine:"builtin"}
     ├─ serializer_unavailable (no buffer / no FS write proof) ─► fall through to 2 (auto only)
     ├─ per-prop/instance failures ── counted, still success (complete:true may be false if Tier2 skipped — see §9)
     └─ caps/timeout/io ──► typed failure, NO fallback (executor would not fix caps; §9 matrix)
2. engine="executor" (or "auto" after 1 unavailable): executor saveinstance() — ONLY if scan-proven function
     └─ pcall(saveFn) with NO arguments (executor option shapes vary; ours are not forwarded blind)
         ├─ ok ──► success{engine:"executor", correlation:"mtime-window"} (§6)
         └─ err ──► typed failure + histogram (step 3 payload)
3. typed failure: {ok:false, code, reason, attempts:[…], histogram:{total,counted,capped,byClass}}
```

Rules: `engine:"builtin"` never calls the executor function; `engine:"executor"` skips the built-in (compat/testing).
"Auto" falls through **only** on `serializer_unavailable`, never on caps/timeout (retrying a 256 MiB place through an
unknown executor writer helps no one and destroys the typed-error contract). The histogram fallback reuses the
existing bounded-inventory idea (audit §3) but MUST respect `maxInstances` (no more fixed 50k `INVENTORY_SUMMARY_CAP`
clamp — the executor subtask replaces that constant's use in this path) and MUST be a structured field, not JSON
smuggled in error text (audit §3/Gap 5). Executor detection for step 2 is the existing scan item `saveinstance`
(typeof probe `probe.saveinstance_typeof`); no fuzzy name discovery (survey §2.5 lesson: ours is the stricter model).

---

## 4. Script capture — D5

Applies to `Script`, `LocalScript`, `ModuleScript` (`Source` string property in both formats).

| Case | Detection (all scan-gated) | `Source` written | Count |
|---|---|---|---|
| Decompile available & succeeds | `decompile` proven; called under `pcall` + timeout race (spawn/`task.wait`, pattern already in loader) | decompiled text | `scripts.decompiled++` |
| Decompile absent, bytecode opt-in on | `getscriptbytecode` proven AND `scripts.saveBytecodeIfNoDecompile:true` | binary: `Bytecode 0x1D` prop instead of `Source`; XML: placeholder (below) | `scripts.bytecodeStored++` |
| Decompile absent/timeout/error, or bytecode off | — | placeholder comment (exact shape below) | `scripts.placeholders.<reason>++` |
| `noscripts:true` option | caller choice | placeholder `reason="noscripts"` | `scripts.placeholders.noscripts++` |
| Server-only script (not readable on client) | read/decompile fails with not-visible/absent source | placeholder `reason="server_only"` | `scripts.serverAbsent++` |

Placeholder (frozen shape, both formats; XML escapes it as text content):
```
--[[
  saveinstance: source unavailable (reason=<server_only|decompile_unavailable|decompile_timeout|decompile_failed|noscripts>)
  class=<ClassName> path=<dot.path>
]]
```
Counts are always reported (`scripts:{total,decompiled,placeholders:{…},bytecodeStored,serverAbsent}` from §9).

**Egress prohibition (hard):** v1 MUST NOT send bytecode or source to any third party — no `request`/`http_request`
decompiler calls, no `api.lua.expert`-style fallback (survey §2.4/§5 documents that pattern only to reject it).
A future opt-in would be a host-mediated, user-visible epic, not a loader option. Bytecode default is **off**
(binary `Bytecode` values are disregarded by Studio per spec and unsigned bytecode is unsafe to run; storing it is
a deliberate user choice, recorded in the result as `scripts.bytecodeStored`).

---

## 5. Streaming / transport — D6, D7, D8

### 5.1 Primary transport: loader FS slices

The loader serializes in slices and writes each slice to the executor filesystem (scan-proven `makefolder` +
`writefile`/`appendfile` — all already in the catalog): first slice `writefile(artifactPath, chunk)`, subsequent
slices `appendfile(artifactPath, chunk)`, where chunks are Luau strings produced from `buffer.tostring` (bytes
preserved exactly; no UTF-8 decode anywhere on this path). Bridge job payloads/results then carry only metadata —
immune to the 64 MiB `MAX_BODY`, the 20,000,000-char serialize-string cap, and base64's +33% — which is why this is
primary over result-chunking (survey §7 #9/#13, audit §8.3).

Destination: `<workspace>/.roblox-mcp/exports/<exportId><ext>.partial` (workspace root = executor FS root the
executor already exposes; loader creates `.roblox-mcp/exports` via `makefolder` when proven, else writes exportId
files at FS root). The `.partial` suffix is the completeness marker (there is no rename primitive in the catalog).

### 5.2 Slicing / yielding

Handlers run in spawn threads (max 4 in flight — serializer uses 1 slot; a second concurrent export on the same
client MUST fail `invalid_argument` reason `export_in_progress`, enforced loader-side by a module flag).
Slice = write at most `chunkBytes` (default 4 MiB) **and** yield when either (a) ≥2,000 instances processed since
last yield, or (b) ≥16 ms wall-clock since last yield (checked every 256 instances); yield = one `task.wait()`.
Flush = the `appendfile` call itself (no in-memory mega-string; peak extra memory ≤ one slice + one class buffer §5.3).

### 5.3 Two-pass structure (required by INST/PROP grouping)

Pass 1 (enumerate): iterative walk (`GetChildren` stack, no recursion depth risk, no `GetDescendants` mega-table),
recording per instance: referent, class, parent referent; classes in first-appearance order. Live-tree caveat:
instances added/removed mid-export are tolerated — per-instance `pcall`s everywhere, vanished instances count
`skipped.vanished`, new instances are simply absent (reported via `instancesEnumerated` vs `instancesWritten`).
Pass 2 (emit): write header (counts known from pass 1) → `SSTR` (built during pass 2 buffering per class) →
per class `INST` + its `PROP` chunks (values buffered per (class,property) column then interleaved-encoded;
column buffering is bounded by class size and flushed per class) → `PRNT` post-order → `END`.
XML mode: single pass suffices but MUST reuse pass-1 enumeration for referent/parent tables.

### 5.4 Progress channel

Loader POSTs structured JSON messages on the **existing** `/log` endpoint:
`{"kind":"saveinstance_progress","exportId":"…","phase":"enumerate|serialize|scripts|done|failed","instancesDone":N,"instancesTotal":N|null,"bytesWritten":N,"elapsedMs":N}`.
Host side (tools/bridge subtask): the `/log` handler recognizes this shape and records the latest snapshot per
`exportId`; `job_status` for an export job (and the awaited tool's failure result) surfaces it as `progress`.
Throttle: ≥250 ms between messages and ≤ `PER_JOB_LOG_CAP` per job (§2.1). Progress on the awaited (non-`job_start`)
call appears only in the final/failure result — there is no streaming MCP response, and v1 does not invent one.

### 5.5 Caps (defaults, all validated host-side before dispatch)

| Cap | Default | Hard clamp | Meaning |
|---|---|---|---|
| `maxInstances` | 200,000 | 1,000,000 | pass-1 enumeration stop; exceeding ⇒ `too_large` (covers the 156k target; replaces the 50k histogram clamp on this path) |
| `maxBytes` | 256 MiB (268,435,456) | 1 GiB | total artifact bytes; checked per slice ⇒ `too_large`, `.partial` left in place |
| `timeBudgetMs` | 600,000 | 1,800,000 | loader wall-clock deadline (`tick()` checked per slice) ⇒ `timeout` |
| tool `timeoutMs` (bridge) | derived: `clamp(timeBudgetMs+30_000, 60_000, 1_860_000)` when unset | 1,860,000 | the one-shot bridge timer must outlive the loader budget (today's 30 s default is unusable here) |
| `chunkBytes` | 4 MiB | 16 MiB | FS flush slice (§5.2) |

### 5.6 Fallback transport: chunked job results (only when FS writes unproven)

If `writefile`/`appendfile` are not scan-proven, the same pass-1/pass-2 writer emits via repeated bounded jobs
(kind `saveinstance_export_chunk`, §9) with `cursor` (byte offset into the logical artifact is **not** reusable —
chunks are generated sequentially, so cursor = opaque loader-held state token `chunkCursor` returned per call,
valid until export completes or `timeBudgetMs` lapses). Each result: `{chunkCursor, dataB64, bytes, done}` with
raw chunk ≤2 MiB ⇒ base64 ≤2.8M chars, safely under both the 20M serialize cap and 64 MiB body cap. Host decodes
to `Buffer` and appends via the binary-safe VFS path (§6), assembling the final artifact host-side. This transport
MUST NOT be used when FS writes are proven (latency + overhead), and MUST be labelled `transport:"job-chunks"` in
results. (It also preserves a no-FS fallback for executors with read-only workspaces.)

### 5.7 Typed error taxonomy (export + retrieve share this enum)

`too_large | timeout | invalid_argument | not_found | io` — reusing the retrieve-side enum pattern
(audit Gap 5/§8.4) instead of error-text regex. Every failure result: `{ok:false, code, reason, exportId?,
engine?, attempts:[{engine,outcome:"ok"|"unavailable"|"failed",detail}], partial:{artifactPath,bytesWritten}|null, progress?, histogram?}`.
Mapping: caps⇒`too_large` (`max_instances`/`max_bytes` reasons); deadline⇒`timeout` (`time_budget`/`bridge_timeout`);
bad args/roots/options/concurrency⇒`invalid_argument`; retrieve-no-file⇒`not_found`; FS/serializer/completeness⇒
`io` (`fs_write_failed`, `prop_count_mismatch`, `incomplete_artifact`, `serializer_unavailable`).
Partial semantics: `.partial` artifacts are **never** promoted silently; retrieve validates completeness (§6)
and refuses partials unless `allowPartial:true` (then `complete:false` in its result). Cleanup of stale partials
(`delfile`, scan-gated) is best-effort and out of the success path.

---

## 6. Retrieve fixes required (tools subtask) — D9

These are prerequisites for binary (§1) — the audit's Gap 6 corruption bug MUST land fixed before/with the writer:

- **R1 Binary-safe VFS:** add `writeBuffer(path, Buffer)` / `appendBuffer(path, Buffer)` to `VirtualFS`
  (`fs.writeFile`/`appendFile` on the Buffer — no encoding parameter), and a matching `WriteVfsLike` surface.
  Text `writefile` stays for text callers. Export storage uses a `VirtualFS` instance whose `maxFileBytes` is the
  call's `maxBytes` (default 256 MiB), not the 10 MiB global default.
- **R2 Streaming caps:** `DEFAULT_RETRIEVE_MAX_BYTES` 5 MiB → **256 MiB** (aligned with §5.5; still caller-clampable).
  Retrieve streams (`createReadStream`, 1 MiB chunks) into the VFS append path with incremental hashing; the whole
  file is never held as decoded text. Cap checks: pre-flight `stat.size`, per-chunk cumulative, post-write stat.
- **R3 Hash/size over stored bytes:** `sha256` and `size` describe exactly the bytes written to the VFS
  (hash the `Buffer`s passed to `writeBuffer`/`appendBuffer`), and the destination stat size MUST equal the source
  size else `io` (`stored_size_mismatch`). Today's source-hash/stored-text divergence (audit Gap 6) is removed.
- **R4 Correlation:** `saveinstance_export` success returns `{exportId, artifactPath, artifactName, startedAtMs}`
  (exact executor-relative path for built-in/chunk transports). Host persists an export record
  (`.roblox-mcp/exports/<exportId>.json`: paths, format, engine, started/completed, size, sha256-if-known).
  `saveinstance_retrieve` accepts `exportId` (preferred — exact `sourcePath` from the record, no directory guessing)
  or explicit `sourcePath`; legacy newest-mtime mode remains only as last resort and its result MUST carry
  `correlation:"mtime-window"` (vs `"exportId"`/`"explicit-path"`) plus `confidence:"low"`.
- **R5 Completeness validation:** for `.rbxl`/`.rbxm`, the stored file must end with a well-formed `END` chunk
  (final 25 bytes: 16-byte chunk header named `END` + 9-byte `</roblox>` magic) and for `.rbxlx`/`.rbxmx` must end
  (modulo whitespace) with `</roblox>`; `.partial` suffix or failed check ⇒ `io`/`incomplete_artifact` unless
  `allowPartial:true`. Executor-engine artifacts (unknown writer) get the same check, reported not assumed.
- **R6 Tests:** binary round-trip fixture containing all 256 byte values + a minimal valid binary header;
  retrieved bytes asserted `Buffer.equals` source; caps/hash/correlation cases. (Today's fixture is text-only,
  audit §6.)
Retrieve result shape: `{storedPath, sourcePath, size, sha256, format, complete, correlation, exportId?}`.

---

## 7. Wire protocol & pin impact — D10, D11

**Decision: NO BUMP.** `BRIDGE_PROTOCOL_VERSION` (host) and loader `PROTOCOL_VERSION` stay `"14"`.
Rationale: v1 adds no framing, header, endpoint, or envelope change — new loader handler kinds ride the existing
`/poll` job envelope, results ride `/result`, progress rides existing `/log` message strings (§5.4), and the
chunk fallback (§5.6) is ordinary job-result data. Per repo rule 3, a bump is for wire-format changes; payload
evolution inside the envelope is what handler kinds are for, and mismatch is warn-only by design. Old loader +
new host: export handler absent ⇒ typed `io`/`serializer_unavailable` path (§3 step 3 still applies via executor
fallback if proven). New loader + old host: handlers simply never invoked.
**Bump-forcing (forbidden in v1):** any new HTTP endpoint (`/progress`, `/upload`, …), any header change, any
change to `/poll`/`/result`/`/log` body schema. If an implementer believes one is unavoidable, they stop and
escalate — bumping to `"15"` then requires both constants together plus every pinned assertion
(`test/bridge-wait-client.test.ts`, `test/bridge-round2.test.ts`, `test/loader-selfupdate-static.test.ts`,
`test/loader-round2-static.test.ts`, `test/livebug-loader.test.ts`, `test/helpers/mock-client.ts`, docs).

**Pin impact (flagged, deliberate):**

| Pin | Before | After (this design) | Files |
|---|---|---|---|
| Registered tools | 139 | **139** (no new tools; chunk kind is a loader HANDLERS kind + `LOADER_JOB_KINDS` entry, not an MCP tool) | `test/tools-wiring.test.ts:371,376,563` unchanged |
| Listed (win32, startup) | 75 | **76** | `test/tools-wiring.test.ts:731`, `test/smoke.test.ts`, `test/auto-tools.test.ts:165`, `test/features.test.ts:165` |
| Gated | 64 | **63** | same files; arithmetic 76+63=139 preserved |
| `TOOL_REQUIREMENTS.saveinstance_export` | `[["saveinstance"]]` + probe | capabilities `[]` (pure-Luau, `signal_extras` pattern); executor detection via cached scan `present.saveinstance`, not listing | `src/probe/requirements.ts:386`, `test/requirements.test.ts:425` (pin replaced, not deleted) |
| Loader static pins | executor-delegation shape | replaced: built-in handler present, no `writefile(` restriction (now required §5.1), histogram cap no longer 50k on this path | `test/loader-fix18-static.test.ts:268-281` |
| MB-35 behaviour | timeout-by-regex + `bounded_inventory` hint | superseded by §5.7 typed results; test updated to assert `code:"timeout"` + `attempts`/`histogram` structure | `test/livebug-tools-functional.test.ts:739-784` |
| Protocol `"14"` pins | — | **unchanged** (no-bump) | §7 list above untouched |
| Confirmation tier | export `destructive`, retrieve `mutating` | **unchanged v1** (executor fallback has unknown side effects; re-tiering needs built-in-only proof — audit Gap 9 note kept) | `src/security/confirmation.ts:42,64` |

---

## 8. Licence — D12

### 8.1 Clean-room boundary (AGPL lineage)

USSI and every fork named in survey §2/§3 (`UniversalSynSaveInstance` mirrors, `BetterSaveinstance-Complete`,
`CompleteSavePlace`, `USSI-Redux`) are **AGPL-3.0(-only) + §7(b)**. From them we take **ideas and facts only** —
the `CanSave&&CanLoad` rule as a format fact, chunked-buffer/yield shapes, option-name parity checklists, failure
modes — implemented independently from the MIT specs. MUST NOT migrate: source text, comments, descriptor tables,
dumper outputs, or close paraphrases (survey §7 non-negotiables 1–2). Also excluded as sources: `RobloxAPI/spec`
(CC-BY-SA-4.0 — factual reference only, no prose copied), `MaximumADHD/Roblox-Client-Tracker` (no licence file —
never vendored, never runtime-fetched), `rbxlx/SomeHub` (no licence), and every no-licence/defective repo in
survey §6 (`RiseBlox`, `Dino-V`, `RealBeemo`, `SeorbSaveInstance`, `Devraj2010isme` archive).

### 8.2 Approved MIT reuse (complete list for v1)

Pinned to survey-observed HEADs (2026-12-20); the implementation subtask MUST re-verify each licence file at the
pinned commit and copy its copyright line verbatim into `attribution.md` (§8.3) — short SHAs below are the
survey's; fetch the full SHA at implementation time.

| Component | Pinned commit | SPDX / holder | Approved use |
|---|---|---|---|
| `rojo-rbx/rbx-dom` — `docs/binary.md`, `docs/xml.md` | `9b2a1d2` (2026-12-16) | MIT © 2018-2025 The Rojo Developers | normative format spec for §1 (facts/chunk layout/type IDs restated in our own words) |
| `rojo-rbx/rbx-dom` — `rbx_dom_lua/src/database.json` + `patches/*.yml` | `9b2a1d2` | MIT (same) | **generation input** for §2 subset; patches as generation overrides + fixture expectations |
| `rojo-rbx/rbx-dom` — `rbx_binary` tests | `9b2a1d2` | MIT (same) | F7 cross-read validation vectors |
| `Dekkonot/rbx-binary-format` | `9d2a092` (2020-07-28) | MIT © 2020 Micah Reid | executable reference / test-vector cross-check only (no Luau code ported v1) |
| `MaximumADHD/Roblox-File-Format` | `68f3f6e` (2026-12-18) | MIT © 2019-Present MaximumADHD | F7 reader cross-check; `PropertyPatches` as factual cross-reference for §2.2 |
| `tapple/pyrxbm` | `1c91143` (2024-01-10) | MIT © 2022 Tapple Gao | fixture generation for §1.3 |
| `Anaminus/rbxmk` | `8ea7575` (2023-02-14) | MIT © 2017 Anaminus | reference only |
| `rojo-rbx/remodel` | survey §4 (2023-07-22) | MIT © 2020 Lucien Greathouse | reference only |
| `Dekkonot/rbx-instance-serializer` | `23f772f` (2022-04-25) | MIT | property-notes reference only |
| `twepro823-beep/D.E-save` | `8e4a272` (2026-06-10) | MIT © 2026 Methaw | approved-optional reference; not needed for v1 (clean-room from specs preferred) |

Any additional reuse beyond this table requires amending §8.3 first. The generated DB chunk in the loader MUST carry
a provenance header comment:
`-- GENERATED from rojo-rbx/rbx-dom@<full-sha> database.json + patches/*.yml (MIT, The Rojo Developers) by scripts/gen-saveinstance-db.mjs — do not edit by hand. See attribution.md.`

### 8.3 `attribution.md` duties (new file, implementation subtask creates it at repo root)

For each §8.2 row actually used: repo URL, full pinned commit SHA, SPDX identifier, copyright line **verbatim from
that repo's licence file at that commit**, the licence text/URL, and a one-line statement of what was taken
(spec facts / generated subset / test vectors). Plus a closing statement: "No AGPL-3.0 code from the
UniversalSynSaveInstance lineage is included in this project; serializer ideas were implemented clean-room from
the MIT specifications above." The generator script MUST refuse to run against unpinned/unverified inputs.

---

## 9. Interfaces (examples are normative shapes; field names frozen)

### 9.1 MCP tool `saveinstance_export` (args)

```json
{
  "root": "game",                       // or instance path string resolvable by loader; default "game"
  "format": "binary",                   // "binary" (default) | "xml"
  "engine": "auto",                     // "auto" | "builtin" | "executor"
  "maxInstances": 200000,
  "maxBytes": 268435456,
  "timeBudgetMs": 600000,
  "scripts": { "mode": "decompile-or-placeholder", "saveBytecodeIfNoDecompile": false, "perScriptTimeoutMs": 3000 },
  "confirm": true,
  "timeoutMs": 660000,                  // optional; derived per §5.5 when omitted
  "client": "Solara#1"
}
```
Validation (host-side, before dispatch): unknown keys rejected; integers clamped per §5.5 with clamps reported
in the result (`capsEffective`), never silently beyond hard limits; `options: unknown` passthrough (today's shape)
is removed.

### 9.2 Loader job `saveinstance_export` (payload → result)

Payload: `{exportId, root, format, maxInstances, maxBytes, timeBudgetMs, scripts:{saveBytecodeIfNoDecompile, perScriptTimeoutMs}, artifactRelHint}` (`artifactRelHint` = `.roblox-mcp/exports/<exportId>` base; loader appends ext/`.partial`).

Success (built-in, FS transport) — loader return value (`dispatch` wraps it as `{ok:true, value:…}`):
```json
{ "exportId": "si-…", "engine": "builtin", "transport": "fs", "format": "binary",
  "complete": true, "artifactPath": ".roblox-mcp/exports/si-….rbxl.partial", "artifactName": "si-….rbxl.partial",
  "sizeBytes": 1234567, "sha256": null /* loader-side only if crypt.hash proven; host retrieve is authoritative */,
  "sstrHash": "zero", "instancesEnumerated": 156001, "instancesWritten": 156001,
  "classes": 94, "capsEffective": {"maxInstances":200000,"maxBytes":268435456,"timeBudgetMs":600000},
  "props": {"written": 412000, "discoveredExtra": 0},
  "scripts": {"total": 312, "decompiled": 288, "placeholders": {"server_only": 20, "decompile_failed": 4},
              "bytecodeStored": 0, "serverAbsent": 20},
  "skipped": {"tier2Deferred": {"terrainVoxel": 1}, "attributes": 17, "propReadFailed": 3,
              "typeMismatch": 0, "hiddenReadFailed": 0, "unknownClass": 2, "vanished": 0},
  "elapsedMs": 48120, "attempts": [{"engine":"builtin","outcome":"ok"}] }
```
`complete:false` ⇒ artifact is structurally valid (END written) but Tier 2/attribute loss occurred — still a
success result, never silent. Executor-engine success differs only in: `engine:"executor", transport:"executor-fs",
correlation:"mtime-window", artifactPath:null, startedAtMs` (host adds `exportId` + record per §6 R4).

Chunk-fallback job `saveinstance_export_chunk`:
```json
// request:  {"exportId":"si-…","chunkCursor":null,"chunkBytes":2097152, ...caps/scripts as above}
// result:   {"chunkCursor":"…","dataB64":"…","bytes":12345,"done":false,"progress":{…}}
```

Progress log message (existing `/log` body): `{"level":"info","client_key":"…","message":"{\"kind\":\"saveinstance_progress\",\"exportId\":\"si-…\",\"phase\":\"serialize\",\"instancesDone\":90000,\"instancesTotal\":156001,\"bytesWritten\":4100000,\"elapsedMs\":12000}"}`

Failure result (any engine) — tool-level result (loader raises/returns `errorCode` fields; tools layer maps to this shape):
```json
{ "ok": false, "code": "timeout", "reason": "time_budget", "exportId": "si-…", "engine": "builtin",
  "attempts": [{"engine":"builtin","outcome":"failed","detail":"deadline at slice 41"}],
  "partial": {"artifactPath": ".roblox-mcp/exports/si-….rbxl.partial", "bytesWritten": 4100000},
  "progress": {"phase":"serialize","instancesDone":90000,"instancesTotal":156001,"elapsedMs":600004},
  "histogram": {"total":156001,"counted":156001,"capped":false,"byClass":{"Part":81230,"Folder":4011}} }
```

### 9.3 `saveinstance_retrieve` (args → result)

```json
// args:    {"exportId":"si-…", "allowPartial":false, "maxBytes":268435456}
//    or:   {"sourcePath":"<abs path>", …}   // legacy: {"sinceMs":…, "nameHint":…} → correlation:"mtime-window"
// result:  {"storedPath":"exports/si-….rbxl","sourcePath":"…","size":1234567,"sha256":"<hex over stored bytes>",
//           "format":"binary","complete":true,"correlation":"exportId","exportId":"si-…"}
```

### 9.4 Failure matrix

| Scenario | code / reason | Partial kept? | Fallback? | Result extras |
|---|---|---|---|---|
| `maxInstances` exceeded in pass 1 | `too_large/max_instances` | no artifact yet | no | `histogram` (partial counts) |
| `maxBytes` exceeded mid-write | `too_large/max_bytes` | `.partial` | no | `partial{bytesWritten}` |
| Loader deadline | `timeout/time_budget` | `.partial` | no | `progress`, `partial` |
| Bridge timer fires first | `timeout/bridge_timeout` | `.partial` (loader may still finish — host marks unknown) | no | `progress` if any |
| Bad root/options/concurrency | `invalid_argument/…` | no | no | `attempts` empty |
| FS write/append fails | `io/fs_write_failed` | truncated `.partial` | chunk transport only if engine=auto **before any bytes written**; else no | `attempts` |
| No `buffer`/serializer unavailable | `io/serializer_unavailable` | no | **yes → executor** (auto) | `attempts[0].outcome:"unavailable"` |
| Executor `saveinstance()` errors | `io/executor_failed` | unknown (executor-owned) | no (chain end) | `attempts`, `histogram` |
| Both engines unavailable | `io/serializer_unavailable` | no | — | `attempts` ×2 + `histogram` |
| Retrieve: file missing | `not_found` | — | legacy mtime search only if no exportId/path given | `searchedDirs` |
| Retrieve: oversize | `too_large` | — | no | `limit`, `actualSize` |
| Retrieve: incomplete/`.partial` | `io/incomplete_artifact` | stored only if `allowPartial` | no | `complete:false` when allowed |
| Per-property/per-script failures | — (not failures) | — | — | counted in `skipped`/`scripts` |

---

## 10. Traceability checklist (design choice → source finding)

| Choice | Survey finding | Audit finding |
|---|---|---|
| D1 binary primary, uncompressed, INST/PROP/PRNT rules, post-order PRNT | §1#3, §2.2 (USSI XML-only, binary unimplemented), §4 rbx-dom row, §7#1–2 | Gap 1 (no writer exists), §8.2 |
| D1 XML diagnostic mode | §2.2 XML mechanics, §7#1 | Gap 6 (text path survives today) |
| §1.3 Studio fixtures F1–F8 | §8 "Binary in-executor is unproven…verified against Studio round-trips" | §6 (Node tests ≠ live client), AGENTS.md |
| D2 vendored MIT DB primary; no Client-Tracker fetch | §1#4, §2.3, §4 (tracker: no licence), §6, §7#3–4, non-negotiable 3 | Gap 2, §5.5 (no catalog today) |
| D2 runtime merge supplement-only, scan-gated | §2.3, §2.5, §7#5, #14 | §2 gating model, Gap 8 |
| §2.2 alias patches (`Color3uint8→"Color"`, `Health` family) | §2.3 (explicit examples), §7#4 | — (new behaviour; fixture-gated F1/F5) |
| Tier 2 deferral (terrain/unions/attributes) reported | §7#16, §3 (RiseBlox terrain claims unverified) | Gap 2 (no coverage today) |
| SSTR zero-hash deviation + F6 gate | §2.2 (synthetic keys; spec hash unused) | — (open gate §1.3) |
| D4 chain order; caps never fall through; structured histogram | §7#12–13 ideas, §2.6 options parity | Gap 1/3/5, §3 (text-smuggled fallback), §8.4–8.5 |
| D5 placeholder + counts; server scripts honest | §2.4 (`noscripts` placeholder, failed-decompile comment) | Gap 2 |
| D5 no remote decompile egress; bytecode opt-in/off | §1#5, §2.4 (bytecode leaves machine), §5, §7#7–8 | — (privacy decision, survey §8) |
| D6 FS-slice transport primary; double-buffer avoidance | §2.2 (`savebuffer`/`SaveCacheInterval`/`task.wait`), §2.7, §7#9/#13, non-negotiable 4 | §1 (single-shot settle), §8.2–8.3, Gap 3 |
| §5.2 slice/yield budgets; one export per client | §2.7, §7#9 | Gap 3; loader thread model (spawn/MAX_INFLIGHT) |
| §5.4 progress via existing `/log`; throttled vs 200-cap | §2.7 (no host progress channel), §7#15 | Gap 4, §1 bridge plumbing |
| §5.5 caps (200k / 256 MiB / 600 s; derived bridge timeout) | §1#6 (~156k target), §7#9 | Gap 3 (50k cap), §1 (30 s default), Gap 5 (unbounded timeoutMs) |
| §5.6 chunk-job fallback (≤2 MiB raw) | §7#9 (independent chunks joined once) | §8.3 (protocol decision first); bridge 64 MiB + 20M-char serialize cap (verified §0) |
| §5.7 five-code taxonomy everywhere | §7#15 checkpoints idea | Gap 5 (regex timeout), §8.4, retrieve enum precedent `saveinstanceRetrieve.ts:49-63` |
| R1–R3 binary-safe streamed retrieve; hash over stored | §7#13 (keep retrieve path, fix it) | **Gap 6** (UTF-8 corruption, 5 MiB, source-hash), §8.2 |
| R4 exportId correlation; mtime labelled low-confidence | §7#13 (report path+size) | Gap 7 (newest-mtime guess), §3–4 |
| R5 END/`</roblox>` completeness check | §1 spec (`END` as validation) | Gap 6/7 (silent wrong/partial files) |
| D10 no protocol bump; forbidden-changes list | §7#9/#15 (work within existing bridge) | §1 plumbing, §8.3; AGENTS.md rule 3 |
| D11 reuse tool names; ungated listing delta 75→76/64→63 | — | Gap 8, §2 (hard gate), §5.5 (`signal_extras` pattern), §6 pins |
| D12 clean-room + §8.2 MIT table + `attribution.md` | §1#1–2/#7, §6 licence table, §7 non-negotiables 1–2 | §8.5 (honest `capabilities.json`/provenance direction) |

## 11. Open gates owned by implementation subtasks (not re-decisions)

1. F6 zero-hash SSTR Studio verdict — fail ⇒ MD5 (scan-proven `crypt.hash`) becomes Tier-0 prerequisite (§1.1).
2. Generated subset size measurement vs 80 KiB budget; Tier 1 trim list if exceeded (§2.1).
3. `getproperties`/`getspecialinfo` catalog/probe addition (presence tier only) if the supplement is wanted (§2.1).
4. Handler-yield verification under the loader's spawn model (expected safe per §0; prove with F8).
5. Full pinned SHAs + verbatim copyright lines harvested into `attribution.md` (§8.3); §8.2 short SHAs are survey values.
6. `capabilities.json`: add canonical `saveinstance` entry (remedy text) — housekeeping flagged by audit §2, owner: tools subtask.

*End of frozen design. Implementation subtasks: loader serializer (§1–§5), tools/host (§5.5, §6, §7 pins), generator+attribution (§2, §8).*
