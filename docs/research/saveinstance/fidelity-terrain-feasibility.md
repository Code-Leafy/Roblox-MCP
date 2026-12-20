# Terrain voxel feasibility — faithful capture verdict

- **Cell:** `roblox-mcp-8bybl8-mxvqij3s3tc` · **Epic:** `roblox-mcp-8bybl8-mxvqij24r3f` · **Coordinator:** RedMountain
- **Worker:** SwiftHawk · **Date basis:** 2026-12-20 (host/client clocks)
- **Deliverable:** this file only. No tracked code edited.
- **Overall verdict: GO (bounded, two-path)** — B1 can implement faithful Terrain capture for
  non-Expanded (classic smooth) places via raw property passthrough (already DB-wired, live-proven
  readable) **plus** a bounded chunked `ReadVoxelChannels` sidecar/validation capture.
  **One sub-path is PROVEN-BLOCKED:** in-file faithful encoding of Expanded Terrain
  (`VoxelGridAssetContentMap`, binary type `0x23`) and of channel-reconstructed
  `SmoothGrid`/`PhysicsGrid` blobs — their entry contents are spec-opaque, the writer has no
  `0x23` encoder, and the populated Luau surface of that property is unprobed (nil when empty
  here). For that sub-path B1 must ship honest skipped/blocked counters only (design in §5).

## 1. Spec half (static)

### 1.1 Pinned sources (serializer-design §8.2)

- `rojo-rbx/rbx-dom@9b2a1d286a23f997e2f106b66132842b02408275` (MIT © 2018-2025 The Rojo Developers):
  `docs/binary.md` fetched via webfetch; `rbx_dom_lua/src/database.json` (2,637,540 B, DB
  `Version [0,751,0,7511587]`, 983 classes) fetched from the same pin and the `Terrain` class
  extracted; `patches/terrain.yml` checked (only retypes `MaterialColors`).
- Creator Docs (secondary, for Luau API names/shapes only):
  `create.roblox.com/docs/reference/engine/classes/Terrain(.md)` — `ReadVoxels`,
  `ReadVoxelChannels`, `MaxExtents`, `CountCells`.

No API name below was guessed: each was resolved in `binary.md`/`database.json` or Creator Docs
first, then typeof-checked live (§3). `GetVoxels` exists in **neither** source and was proven
absent live.

### 1.2 Exact Studio-binary encoding of Terrain (rbx-dom facts)

Terrain is a single `Terrain` instance (`Workspace.Terrain`, `NotCreatable`, superclass
`BasePart`). In binary it is ordinary `INST` + one `PROP` chunk per serializing property
(range length = 1 instance), with these Terrain-own properties per `database.json`
(`Serializes` only; type IDs from `binary.md`):

| Property | Binary type | Type ID | Notes |
|---|---|---|---|
| `SmoothGrid` | BinaryString (`String`) | `0x01` | **The voxel grid** for classic smooth terrain. Default (empty) = bytes `[1,5]` (base64 `AQU=`). Hidden/NotScriptable/NotReplicated. |
| `PhysicsGrid` | BinaryString | `0x01` | Collision/physics companion grid. Default = 14 B `[2,3,0,…]`. Hidden/NotScriptable. |
| `Materials` | SharedString (`SSTR` index array) | `0x1c` | Material table blob. Default decodes to 308 B. Hidden/NotScriptable. |
| `MaterialColors` | `MaterialColors` custom | — (see below) | Per-material tints; default lists 21 materials × RGB. NotScriptable/Custom. |
| `VoxelGridAssetContentMap` | AssetContentMap | `0x23` | **Expanded Terrain voxels.** In expanded places `SmoothGrid` "only contains a header and the voxels are stored in this property" (`binary.md`). Value format: `u8` flags; optional `BundleAssetId` String (bit0); optional `i64` little-endian `EntryCount` (bit1) + entries `{Key:String, Data:String}`; empty map = 9 B `02 00…00`. **"The contents of `Data` are opaque to implementors."** Roblox writes bundle-id **or** entries, not both; decoders should accept both. |
| `AcquisitionMethod` | Enum (`TerrainAcquisitionMethod`) | `0x12` | Hidden/NotScriptable. Default `0=None`. |
| `SmoothVoxelsUpgraded` | Bool | `0x02` | Hidden. Default `false`. |
| `Decoration` | Bool | `0x02` | Scriptable. Default `false`. |
| `GrassLength` | Float32 | `0x04` | Scriptable. Default `0.7` (valid 0.1–1). |
| `WaterColor` | Color3 | `0x0c` | Default `(0.05, 0.33, 0.36)`. |
| `WaterReflectance` / `WaterTransparency` / `WaterWaveSize` / `WaterWaveSpeed` | Float32 | `0x04` | Defaults `1.0 / 0.3 / 0.15 / 10.0`. |

Plus the inherited `BasePart` serializing set the writer already emits for every part
(`Size` Vector3 `0x0e` default `2044×252×2044`, `CFrame` `0x10`, `Color` Color3uint8 `0x1a`,
`Material` Enum `0x12` default 256, `Transparency`, `CanCollide`, `Anchored`, `Locked`,
`CollisionGroupId`, `CustomPhysicalProperties` `0x19`, surfaces, …).

**DoesNotSerialize (must not be emitted as voxel data):** `ClusterGrid`, `ClusterGridV2`,
`ClusterGridV3` (legacy grids, WriteOnly/NotScriptable), `TerrainDelta`, `MaxExtents`
(ReadOnly), `IsSmooth` (deprecated, always true), `LastUsedModificationMethod`,
`ExpandedTerrainResolved`. The legacy engine is removed per Creator Docs; legacy
`GetCell/SetCell` cell block/orientation data has no modern faithful home.

**`MaterialColors` type ID is the one unresolved spec fact.** `binary.md`'s data-type table
(`0x01`–`0x23`) has no `MaterialColors` entry and `database.json` types it only as the custom
value name `"MaterialColors"`. Do not guess an ID in B1; either verify against a Studio-written
fixture's `PROP` chunk (F7 vector) or report it skipped (§5). XML writes it as a BinaryString
wrapper — suggestive, not proof for binary.

**Current writer state (loader DB subset, `roblox/loader.lua` Terrain row):** emits
`AcquisitionMethod(12)`, `Decoration(02)`, `GrassLength(04)`, `Materials(1c)`,
`PhysicsGrid(01)`, `SmoothGrid(01)`, `SmoothVoxelsUpgraded(02)`, `Water*(0c/04)`.
**Omitted:** `MaterialColors`, `VoxelGridAssetContentMap` (no `0x23`/custom encoder).
Hidden reads already fall back `inst[name]` → `gethiddenproperty` when the DB row is flagged
hidden (`siReadPropValue`). So classic-smooth passthrough is wired; expanded + tints are not.

### 1.3 Voxel semantics (what the grids encode)

- **Voxel size: 4×4×4 studs**, fixed. `ReadVoxels`/`ReadVoxelChannels` take
  `resolution` which **must be exactly `4`**; regions must be grid-aligned
  (`Region3:ExpandToGrid(4)` — min floored, max ceiled to 4-stud multiples).
- **Per-voxel channels (the only modern "grids"):** `SolidMaterial` (Enum.Material) **or**
  `SolidMaterialIndex` (material slot `0..63`; 0=Air, 1=Water reserved, 2..63 writable via
  `SetMaterialSlot`), `SolidOccupancy` (number 0..1), `LiquidOccupancy` (number 0..1).
  There is **no smoothness channel** — smoothness is emergent from the occupancy field
  morphing between cells. `ReadVoxels(region, 4)` is exactly the two-channel convenience
  form `{SolidMaterial, SolidOccupancy}` returning nested `[x][y][z]` tables each carrying a
  `.Size` Vector3; water surfaces as `LiquidOccupancy`, not `SolidMaterial=Water`, in the
  channel API.
- **Engine hard limit:** a single read may not exceed **4,194,304 voxels³**
  (throws above it) — a ceiling to stay far below (§5), not a chunk size.
- **Region bounds:** `MaxExtents` = cells `(−32000,−32000,−32000)..(32000,32000,32000)`
  = 64,000 cells/axis = 256,000 studs/axis → 64000³ = **262,144,000,000,000 voxels**
  absolute bound. Useless as a scan bound; the operative bound is the Terrain instance's
  own `Size`/`CFrame` extent (default `2044×252×2044` studs ⇒ 511×63×511 =
  **16,450,623 voxels**, live-confirmed §3).
- **Legacy chunking (historical, not a capture unit):** pre-smooth `ClusterGridV3` used
  32×16×32-cell chunks (16,384 cells) with run-encoded d1/d2 sections. Modern
  `SmoothGrid`/`PhysicsGrid` internal chunking is inside the opaque blobs. Capture chunking
  is B1's choice (§5) — 128-stud cubes aligned to the 4-stud grid.

### 1.4 Size / time estimates at Blade Ball scale

Anchors: place ≈156k descendants (prior cells; serializer counted 158,295 in the running
export, §3) — instance count does **not** bound terrain; terrain is one instance. Live
anchors measured in §3: `CountCells` ≈ **1,475,500** non-empty voxels; raw grids
`SmoothGrid` 109,846 B + `PhysicsGrid` 80,126 B + `Materials` 323 B + `MaterialColors` 69 B
= **190,364 B** total prop payload (7.8 non-empty voxels per raw byte — run/chunk encoding
is doing heavy compression).

| Capture form | Blade Ball estimate | Default-extent (2044×252×2044) bound |
|---|---|---|
| Raw PROP passthrough (Smooth+Physics+Materials) | **190,364 B measured** | scales with actual grid bytes; cap by `maxBytes`, never by voxel count |
| Channel sidecar, dense compact 3 B/voxel (matIdx u8 + solidOcc u8 + liquidOcc u8) | ≥4.43 MB if clamped to non-empty count; real bbox unknown (see §3 origin probe) → sparse/RLE required | 49,351,869 B (47.1 MiB) dense |
| Channel sidecar, dense 2 B/voxel (no liquid channel) | ≥2.95 MB | 32,901,246 B |
| Channel sidecar over `MaxExtents` | — | 786 TB — proof that Size-clipping + total caps are mandatory |

Sparse chunked sidecar (skip all-Air/zero chunks, RLE per chunk) should land within
roughly 2–10× the 190 KB raw payload for Blade Ball (≈0.4–2 MB) — labelled estimate,
anchored on the measured raw sizes, **not** a measured channel capture. Capture time:
raw hidden-property reads materialised all of the above in one 78 ms client job (§3).
Channel reads: 64 voxels completed in <1 ms in-client (clock floor, `readVoxelsMs=0`) on an
empty chunk — an empty-region fast path says nothing reliable about 1.47M non-empty voxels,
so B1 must budget per-chunk time and counters rather than extrapolate (§5). Treat any
"seconds for whole place" claim as unmeasured until B1 instruments it.

## 2. What "faithful" can and cannot mean here

1. **Faithful-in-file (classic smooth):** emit the Terrain `PROP`s of §1.2 verbatim —
   `SmoothGrid`/`PhysicsGrid` binary strings and `Materials` shared string as read via
   `gethiddenproperty`. This is byte-faithful by construction; no voxel decoding needed.
2. **Faithful-in-file (expanded):** requires encoding `VoxelGridAssetContentMap` (`0x23`)
   with opaque `Data` entries whose format `binary.md` explicitly does not specify, plus
   knowing the populated property's Luau surface. **Blocked** (§3: nil when empty;
   populated surface unprobed; no writer encoder).
3. **Channel-reconstructed grids:** `ReadVoxelChannels` data cannot be re-encoded into
   `SmoothGrid`/`PhysicsGrid`/`VoxelGridAssetContentMap` blobs — those formats are opaque.
   Channel capture is therefore a **lossless sidecar + validation** medium (and the only
   medium available if hidden reads ever fail), never a substitute Studio terrain.
   Occupancy quantisation to u8 in a sidecar assumes the engine's own 1/256 occupancy
   steps (Creator Docs' `WriteVoxels` example uses `OCC_EPSILON = 1/256`) — mark
   quantised values as such; keep float32 if B1 wants zero-loss sidecar (6 B/voxel dense
   ⇒ 98.7 MB over default extent — sparse-only).

## 3. Probe half (bounded, live)

**Gating first.** Initial `executor_status`: client `Frost#6774` (the brief's `#6941` suffix
had already rotated away — loader reloads rotate it; status is authoritative),
`pendingJobs=1`, another worker's export `si-8244553-520343` in `serialize`
(108,501/158,295 instances, 35,321,143 bytes at last progress snapshot). Per brief: **no probe
while `pendingJobs>0`** — coordinator (RedMountain) messaged before probing, spec half done
meanwhile. Re-poll showed `pendingJobs=0`; only then were probes dispatched, re-checking
idle before each script, always targeted `client:"Frost#6774"`, no remotes/input/teleports,
no mutating Terrain calls (`WriteVoxels`/`Fill*`/`Clear`/`CopyRegion`/`PasteRegion` were
typeof-checked only, never invoked).

**Probe 1 — typeof presence + ONE tiny read.** All typeofs via `pcall` member reads:
`ReadVoxels`, `ReadVoxelChannels`, `WriteVoxels`, `CopyRegion`, `PasteRegion`, `FillRegion`,
`FillBlock`, `Clear`, `CountCells`, `CellCenterToWorld`, `GetMaterialColor`,
`GetMaterialSlot`, `GetCell`, `SetCell` → `"function"`. **`GetVoxels` →
`ERR:GetVoxels is not a valid member of Terrain "Workspace.Terrain"`** (exact absence proof,
matching both specs). Props: `MaxExtents:Region3int16`, `Size:Vector3`,
`Decoration:boolean`, `GrassLength:number`, `WaterColor:Color3`, `WaterReflectance:number`,
`IsSmooth:boolean`. Live values: `MaxExtents −32000,−32000,−32000 .. 32000,32000,32000`,
`Size 2044,252,2044` (exactly the DB default extent), PlaceId `13772394625` (Blade Ball).
The single read — `ReadVoxels(Region3(0,0,0 → 16,16,16):ExpandToGrid(4), 4)` — returned
tables with `.Size = 4,4,4` (64 voxels), `materialCounts {Air:64}`,
occupancy min/max/zero/one/partial = `0/0/64/0/0`, 1 distinct occupancy value, samples
`Air@0`; in-client `readVoxelsMs=0` (<1 ms floor), whole job 74 ms. Array shapes are proven;
material/occupancy **variety is not** (origin cube is empty — with 1.47M non-empty cells
elsewhere in the extent, one empty origin chunk must never be read as "place has no terrain").

**Probe 2 — hidden-prop surfaces (length-only, no contents returned).**
`gethiddenproperty` typeof `function` (also scan-present in `executor_status`).
Normal indexing errors `"<name> is not a valid member of Terrain"` for `SmoothGrid`,
`PhysicsGrid`, `Materials`, `MaterialColors`, `VoxelGridAssetContentMap`, `ClusterGridV3`,
`TerrainDelta`, `AcquisitionMethod`. Via `gethiddenproperty`: `SmoothGrid string len=109846`,
`PhysicsGrid string len=80126`, `Materials string len=323`, `MaterialColors string len=69`,
`TerrainDelta string len=0`, `AcquisitionMethod EnumItem`, `SmoothVoxelsUpgraded boolean`,
`ExpandedTerrainResolved boolean`, **`VoxelGridAssetContentMap nil`**,
`ClusterGridV3 nil`. Whole job 78 ms. Blade Ball is therefore **classic smooth, not
Expanded** (`ExpandedTerrainResolved=false` in probe 3) — and the raw-passthrough path is
live-readable in this client today.

**Probe 3 — global bound.** `CountCells()` → `1475500` (number, <1 ms in-client);
`AcquisitionMethod` hidden = `Other`; `SmoothVoxelsUpgraded=false`. Docs define the count
as approximate non-empty cells (material ≠ Air, occupancy > 0).

**Streaming/unloaded regions: unobserved, by design of the one-region budget.** Only the
single loaded origin region was read. Nothing here proves what an unloaded/streamed chunk
reads as (empty Air/0 is indistinguishable from truly empty). B1 §5 therefore records
per-chunk read success and must not label any chunk "authoritatively empty" from a client
whose streaming state is unknown — record `chunkStatus` honestly.

## 4. Verdict

- **GO** — B1 implements §5: (a) verify/keep raw passthrough for `SmoothGrid`, `PhysicsGrid`,
  `Materials` (DB-wired already; live-readable); (b) bounded chunked `ReadVoxelChannels`
  sidecar + slot table as validation/fallback; (c) honest counters for the blocked parts.
- **PROVEN-BLOCKED sub-paths:** in-file `VoxelGridAssetContentMap` (`0x23`) encoding —
  opaque `Data`, no writer encoder, populated Luau surface unknown (empty ⇒ `nil`);
  `MaterialColors` binary type ID unresolvable from the pinned spec; channel→grid
  reconstruction of any Studio blob. If a future place **is** Expanded Terrain, today the
  built-in writer would emit a header-only `SmoothGrid` and silently lose the voxels
  unless §5's sidecar + blocked counter are wired — that is the honest-degradation requirement.

## 5. B1 implementation design (bounded chunked capture)

**Bounds derivation (client, read-only):** clip to voxel space:
`extentStuds = Terrain.Size` about `Terrain.CFrame.Position` (use `Terrain.CFrame`/
`ExtentsSize` semantics B1 verifies at implementation time), intersected with
`MaxExtents`×4 studs. Convert to cell coords by `/4`, `ExpandToGrid(4)` every request
region. If `Size` is zero/implausible, fall back to `MaxExtents` **only** under the total
caps below with `boundsSource:"maxExtents"` reported.

**Chunking:** capture unit **128×128×128 studs = 32×32×32 voxels = 32,768 voxels**
(512 chunks cover the default extent; engine limit 4,194,304 is 128× headroom — never
approach it in Luau tables). Deterministic order: chunk coords iterated `y` outer → `z` →
`x` inner (x fastest, matching legacy chunk cell numbering), origins snapped to
128-stud multiples, edge chunks clipped to bounds and re-`ExpandToGrid(4)`'d.

**Channels per chunk (one `pcall`):** `ReadVoxelChannels(region, 4,
{"SolidMaterialIndex","SolidOccupancy","LiquidOccupancy"})` preferred — slot index
preserves MaterialVariant identity; plus client-side slot table
`GetMaterialSlot(0..63)` → `{baseMaterial:int, variantName, color:[r,g,b]|null}`.
If the channels call errors, one fallback `pcall` with `ReadVoxels(region, 4)`
(material-enum dict form) per chunk, counted as `channelFallbacks`; never retry a failing
chunk in a loop (abort-on-first-error-class per chunk, continue with counter).

**Encoding (sidecar):** per chunk `{originCells:[x,y,z], dims:[nx,ny,nz], status,
materials:{enumOrSlotTable}, solidOcc:"u8|rle", liquidOcc:"u8|rle"}` — occupancy
quantised `round(clamp(o,0,1)*255)` and labelled `occupancyQuantisation:"u8-1/256"`;
all-Air+zero chunks stored as `{status:"empty", rleOnly:true}` (no per-voxel payload).
Sparse-first: a chunk whose every voxel is Air/0 collapses to one record.

**Caps (all hard, all reported, defaults under serializer §5.5):**
`maxChunks=4096`, `maxVoxelsScanned=67,108,864` (2× default extent; truncate with
`truncated:true` + remaining-bounds note), `maxVoxelsStored=16,777,216` non-empty,
`maxSidecarBytes=33,554,432`, `maxChunkVoxels=32,768` (request `>65,536` refused
pre-dispatch), shared `timeBudgetMs` with the export (per-chunk elapsed recorded;
deadline ⇒ stop, flush partial sidecar, `complete:false`).

**Memory ceiling:** one 32,768-voxel chunk's three nested Luau tables are transient
(single-digit MB) — encode and drop before the next chunk; never accumulate voxel tables
across chunks. The sidecar byte accumulator is the only retained growth, capped above.
Raw-passthrough strings are copied once into the PROP stream (Blade Ball: ~190 KB).

**Counters/reporting (honest skipped, frozen field names suggested):**
`terrain:{ present, boundsSource, extentCells, chunksTotal, chunksRead, chunksEmpty,
chunksFailed, voxelsScanned, voxelsNonEmpty(client CountCells cross-check),
rawGrids:{SmoothGridBytes, PhysicsGridBytes, MaterialsBytes, passthroughOk},
materialColors:"captured"|"skipped_unverified_typeid",
voxelGridAssetContentMap:"skipped_opaque_0x23"|"empty_nil"|"populated_blocked",
channelCapture:"ok"|"partial"|"skipped", channelFallbacks, truncated, complete }`.
`CountCells()` cross-check is advisory only (documented approximate) — a mismatch is
reported, never fatal.

**Must-not list for B1:** no `Fill*/Clear/CopyRegion/PasteRegion/WriteVoxels` calls in the
capture path; no second-region-per-chunk retries on error; no `MaxExtents`-unclipped scans;
no JSON-per-voxel sidecar (dense JSON would be ~10× the compact form); no silent default
substitution for unreadable grids (counter + `complete:false`, mirroring design §9
honesty rules); do not emit `MaterialColors`/`0x23` PROP chunks until their binary type
facts are fixture-verified.

## Bugs found

1. **Expanded Terrain voxels are silently unrepresentable in the current writer.**
   `VoxelGridAssetContentMap` (type `0x23`) and `MaterialColors` are absent from the
   generated loader DB subset and no `0x23`/custom encoder exists, while `binary.md`
   states expanded places store their voxels **only** there (`SmoothGrid` = header).
   Any Expanded place exported by the built-in path today loses all terrain geometry
   with no counter. (Not triggered by Blade Ball: classic smooth, §3.)
2. **`GetVoxels` does not exist** — exact live error
   `GetVoxels is not a valid member of Terrain "Workspace.Terrain"`, and it appears in
   neither `binary.md`/`database.json` nor Creator Docs. Any prior plan or code sketch
   naming `Terrain:GetVoxels` is dead; the real reads are `ReadVoxels` /
   `ReadVoxelChannels`. (The local server-side API catalog likewise has no Terrain
   voxel members — `api_lookup` Terrain/ReadVoxels/MaxExtents all miss except
   `Workspace.Terrain`.)
3. **Spec gap, not code bug:** `MaterialColors`' binary type ID is unspecified by the
   pinned MIT spec (custom DB type, no `binary.md` data-type entry). B1 cannot emit it
   faithfully from spec facts alone.
4. **Client-suffix rotation:** the brief's `Frost#6941` was already `Frost#6774` at first
   `executor_status` (another worker's loader reloads rotate the suffix). Any worker
   hard-coding a suffix from an older brief will target a dead client; `executor_status`
   is the only reliable source.

## Did not work well

- **Probe budget vs. questions:** the one-tiny-region constraint proved array shapes but
  sampled only Air@0 voxels — no non-Air material, partial occupancy, liquid, or
  slot-index values were observed live, and unloaded-region/streaming behaviour could
  not be observed at all. Per-voxel cost for real terrain remains unmeasured (empty-chunk
  <1 ms must not be extrapolated).
- **Probe script v1 self-inflicted error:** assumed `Region3.Min/.Max` (Region3 exposes
  only `CFrame`/`Size`; `Min is not a valid member of Region3`). The error fired before
  any `ReadVoxels` call, so the one-read budget survived, but the wrapped methods/props
  stage output was lost with the script. Fixed by `CFrame.Position`/`Size` + per-access
  `pcall`s. Recorded here so B1 probe code wraps every member access.
- **Busy-client deferral cost wall-clock, not correctness:** the first `executor_status`
  (`pendingJobs=1`, export `si-8244553-520343` mid-serialize) forced spec-first ordering;
  correct per brief, but total cell latency included waiting for a foreign export whose
  completion this cell could not observe directly (last progress snapshot predated
  idle by ~4 minutes).
- **`executor_status.game` was `null`** for the live client throughout (as in the prior
  live-verification cell); place identity had to be proven in-client (`PlaceId`).

## Wishes

- A **populated Expanded Terrain** place (or a Studio-authored fixture) to probe the
  `VoxelGridAssetContentMap` hidden-read surface when non-empty (string? table? userdata?)
  and its entry keys — the single missing fact gating the blocked sub-path.
- A Studio-written `.rbxl` fixture containing Terrain `PROP`s for `MaterialColors` and
  `VoxelGridAssetContentMap`, so B1 can pin both type IDs/formats from bytes (F7-style)
  instead of spec silence.
- One sanctioned **non-empty channel probe** allowance (e.g. a chunk known to contain
  terrain, chosen via `CountCells`/bounds) in a future cell, to measure real per-voxel
  cost, liquid/slot channels, and occupancy quantisation steps.
- `executor_status` to surface in-flight export progress (exportId/phase) per client, so
  "another worker is exporting" is a first-class fact instead of buried in `recentLogs`.
- The server-side API catalog to include Terrain methods (`ReadVoxels`,
  `ReadVoxelChannels`, `CountCells`, `MaxExtents`) — currently resolving them requires
  leaving the catalog for Creator Docs.
