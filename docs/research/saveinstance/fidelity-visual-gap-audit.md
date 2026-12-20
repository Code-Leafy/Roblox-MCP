# Fidelity / visual-gap audit — `si-6939772-849223.rbxl` (A4 baseline)

- **Cell:** `roblox-mcp-8bybl8-mxvqij468qn` (A4) · **Epic:** `roblox-mcp-8bybl8-mxvqij24r3f` · **Coordinator:** RedMountain
- **Subject file:** `C:\Users\Artin\AppData\Local\Frost\data\Workspace\.roblox-mcp\exports\si-6939772-849223.rbxl`
  — **32,122,527 B**, measured by a read-only Node walker written to Temp (`rbxl-walk2.mjs` + follow-ups;
  scripts are scratch, not shipped). No live client contact; no tracked edits.
- **⚠️ Baseline caveat (explicit):** this export **predates the in-flight ModuleScript fix**. Its numbers are
  the *before* baseline for B3's re-measure, not current-writer truth. The vendored property DB at export
  time held **482 classes** (`docs/research/saveinstance/attribution.md:44`); the working tree now holds
  **532** (post-fix, in-flight `roblox/loader.lua` diff — measured, not committed). Class-absence counts
  below are stated against both.
- **Spec/matrix sources:** `serializer-design.md` §1 (format) + §8 (MIT pins) and MIT `rojo-rbx/rbx-dom`
  `docs/binary.md` + `rbx_dom_lua/src/database.json` (pinned `9b2a1d2…`, fetched for this audit; DB =
  983 classes). Parse self-validates: 3,137 chunks (1 SSTR, 316 INST, 2,818 PROP, 1 PRNT, 1 END),
  **0 anomalies** (all uncompressed, reserved fields zero, walk ends exactly at EOF).

## Headline numbers (B3 re-measure baseline)

| Measure | Value |
|---|---|
| File size / instances (header) | 32,122,527 B / **157,929** |
| Classes in file (INST chunks) | **316** (315 named + 1 empty-name class, 5 instances — see Bugs) |
| `0x22` Content PROP chunks in file | **0** — but **65** (class,prop) pairs should exist on 27 present classes |
| Instances bound to a missing Content prop | **62,241 (39.41%)**; missing values ≈ 62,241 (rows are per-class bound) |
| AttributesSerialize PROP chunks | **0** (all 157,929 instances unknowable — estimate) |
| Terrain voxels | **Present** (classic smooth): SmoothGrid 109,846 B + PhysicsGrid 80,126 B; expanded `0x23` absent |
| UnionOperation instances (verified) | **3**, all CSG blobs empty (index-0 SharedString) |
| UniqueId/HistoryId values | 143,838 (414 props), **100% zero** = 2,301,408 B (**7.17%** of file) |
| ModuleScript Source | **Absent on 44,873 / 44,873 (28.41%)** — baseline predates fix |
| Parseable asset references | `rbxassetid://` **46 distinct** raw strings; **0** typed MeshId/Texture/Image/SoundId props |

## Per-gap quantification

Percentages are of 157,929 instances unless stated; "% bytes" is of 32,122,527 B where attributable.
Visual-impact rank: 1 = worst (visible breakage on open), 5 = cosmetic/metadata only.

### G1 — `0x22` Content props absent per class · Rank 1 · Owner A1→B1

Cross-reference: MIT DB matrix — properties with `DataType.Value == "Content"` whose canonical
serialization is `Serializes`/`SerializesAs` — intersected with classes present in the file.
**File contains zero `0x22` PROP chunks.** 65 (class,prop) pairs are missing on 27 present classes;
62,241 instances (39.41%) carry ≥1 missing Content value. Top offenders (instances × missing props):

| Class | Instances | % of all | Missing Content props |
|---|---:|---:|---|
| ImageLabel | 9,573 | 6.06% | ImageContent |
| ParticleEmitter | 7,289 | 4.62% | DetailContent, TextureContent, WarpContent |
| Folder | 4,785 | 3.03% | ExplorerIconContent |
| ImageButton | 4,055 | 2.57% | HoverImageContent, ImageContent, PressedImageContent |
| Animation | 3,637 | 2.30% | AnimationContent |
| MeshPart | 2,134 | 1.35% | MeshContent, TextureContent |
| Sound | 894 | 0.57% | AudioContent |
| Model | 855 | 0.54% | ExplorerIconContent |
| Beam | 819 | 0.52% | TextureContent |
| ScrollingFrame | 263 | 0.17% | Bottom/Mid/TopImageContent |
| Decal | 195 | 0.12% | EmissiveMask/MetalnessMap/NormalMap/RoughnessMap/Texture/TexturePackContent |
| SurfaceAppearance | 133 | 0.08% | +5 more map Contents |
| CharacterMesh | 97 | 0.06% | BaseTexture/Mesh/OverlayTextureContent |
| Trail, Pants, Shirt, ColorCorrectionEffect, ParticleEmitter2D, PackageLink, Sky (×8), MaterialVariant (×6), ImageHandleAdornment, ShirtGraphic, TerrainDetail (×6), InputBinding, ScreenshotHud, UserInputService | 271 combined | 0.17% | (per DB matrix) |

Impact: every image/texture/mesh/sound/animation reference above opens blank in Studio. Legacy
ContentId string props (`Texture`, `Image`, `SoundId`, `MeshId`, `AnimationId`) are **also absent**
(0 in file), so there is no fallback carrier — the references are simply gone, not downgraded.
Attributable bytes: **0 B present to lose** (the gap is the missing payload itself; a fixed export
will *grow*). Note 24 further Content rows sit on classes absent from the file (89 DB rows − 65 present).

### G2 — AttributesSerialize absent · Rank 3 · Owner A2→B1

0 `Attributes`/`AttributesSerialize` PROP chunks in the file. **Every instance's attribute set is
unknowable from the file** — upper bound 157,929 (100%). *Estimate (labelled):* the true holder count
cannot be recovered from this artifact; A2's design (`fidelity-attributes.md` §4–5) shows the writer
counted `skipped.attributes` at enumeration time, but that counter is not stored in the file. Visual
impact is indirect (gameplay logic, data-driven visuals) rather than pixels. Bytes: 0 present.

### G3 — Terrain voxel data · Rank 2 (for expanded places) / 5 here · Owner A3→B1-or-blocked

1 Terrain instance. **Classic-smooth voxels ARE present**: `SmoothGrid` (0x01) = 109,846 B (0.34%),
`PhysicsGrid` (0x01) = 80,126 B (0.25%) — non-empty, byte-identical to A3's live probe lengths.
Missing: `VoxelGridAssetContentMap` (`0x23`, Expanded Terrain) — 0 props; `MaterialColors` — 0 props;
`Materials` (0x1C) present but index 0 = empty string (4 B). This place is classic smooth
(1,475,500 non-empty cells per A3 `CountCells`), so **no terrain geometry is lost in this file**;
an Expanded place exported today would lose all voxels silently (A3 §4 proven-blocked sub-path).

### G4 — Union CSG / MeshData deferred · Rank 2 · Audit-only honest list

`UnionOperation` = **3** (verified in file). All deferred blobs point at SharedString index 0 (the
file's single empty string — SSTR holds exactly one, empty, entry):
`MeshData2`/`ChildData2`/`AeroMeshData`/`PhysicalConfigData`/`SolidMeshHolder` empty on all 3 unions;
legacy string `MeshData`/`ChildData` also empty-valued. Same pattern upstream: `MeshPart.AeroMeshData` +
`PhysicalConfigData` empty on **2,134** MeshParts; `Model/Workspace.ModelMeshData`+`SlimHash`+
`SlimNormalizationData` empty on **856** instances. Affected shells: 3 unions (0.002%), but mesh
*geometry* for 2,134 MeshParts (1.35%) rides only on the (missing, G1) MeshContent reference.
Bytes attributable: index arrays only (13,540 × 4 B ≈ 54 KB, 0.17%).

### G5 — UniqueId zeroed · Rank 5 · Audit-only honest list

414 `0x1F` PROP chunks (`UniqueId` + `HistoryId`, 207 classes each), covering **71,919 instances
(45.54%)** × 2 values = **143,838 values, 100% all-zero** (16 B each = 2,301,408 B, **7.17%** of the
file is zeros). The remaining 86,010 instances (54.46%, incl. all 44,873 ModuleScripts) have no
UniqueId prop at all. Studio regenerates IDs on load; impact is identity/dedup fidelity only.
`SourceAssetId` (0x1B) is likewise 0 on every sampled class (210 props).

### G6 — Script coverage by class · Rank 4 (visual) / Rank 1 (functional) · Audit-only honest list

**This file predates the ModuleScript fix** — measured precisely from file:

| Class | Instances | Source prop | Non-empty | Empty | Source payload |
|---|---:|---|---:|---:|---:|
| LocalScript | 1,864 | present (0x01) | **1,864 (100%)** | 0 | 6,873,746 B (21.40%), 6,866,280 chars |
| Script | 63 | present (0x01) | **63 (100%)** | 0 | 60,670 B (0.19%), 60,416 chars |
| ModuleScript | **44,873** | **ABSENT** (props = Name, archivable only) | **0** | n/a | 0 B |

ModuleScripts are 28.41% of all instances and 95.87% of all script instances (46,800 total);
their absence is total, not partial. LocalScript+Script capture is complete (1,927/1,927 non-empty).

### G7 — Asset-ID references (ID-only format limit) · Rank 1 (with G1) · Audit-only honest list

Parseable typed props: **none** — `MeshId`/`TextureID`/`TextureId`/`Image`/`SoundId` string props =
0 occurrences in the PROP stream (and 0 `0x22` carriers, G1). What *is* in the bytes, as raw
string-column content: **46 distinct `rbxassetid://<id>` strings** (177 occurrences), **11,967**
`rbxasset://` occurrences, 562 `http://` / 2 `https://` (raw byte-scan counts; distinct-ID count is
from the regex-validated `rbxassetid://[0-9]+` set). So references survive only where a *different*
string property happened to carry them (e.g. Text/Value columns) — incidental, not systematic.
Format limit (stated): binary carries IDs/URIs only; asset *bytes* are never embedded — Studio must
re-fetch by ID, which fails for private/off-catalog assets regardless of this writer.

### G8 — DB classes vs present classes · Rank 4 · Audit-only honest list

MIT DB: **983** classes. Vendored subset: **482 at export time / 532 working-tree post-fix**.
File: **316** INST classes (315 named + empty-name). Absent vs the 532-entry working subset: 299 —
of which **211 are services** (AccountService, DataStoreService, PluginService, Studio*Service,
MessagingService, …: overwhelmingly Studio-only/server-only/editor-internal services that a client
export legitimately never holds) and **88 non-services dominated by abstract bases**
(`Instance`, `BasePart`, `GuiObject`, `PVInstance`, `LayerCollector`, `PostEffect`, `Constraint`,
`JointInstance`, `DataModel` itself — virtual root, concretely represented via `Workspace` etc.).
Categorization verdict: **absent ≈ expected** (abstract or non-replicating); **unexpectedly missing =
unprovable from the file alone** — no absent concrete, client-replicable class with instances in the
live place can be identified statically. One anomaly: a class with **empty name** (5 instances)
is present in the file (see Bugs).

## Assignment table (each gap → exactly one owner)

| Gap | Owner | B3 re-measure check |
|---|---|---|
| G1 Content 0x22 absent (65 pairs / 62,241 inst) | **A1 → B1** | re-walk: `0x22` PROP count > 0; per-class pairs match DB matrix |
| G2 AttributesSerialize absent (≤157,929, estimate) | **A2 → B1** | `AttributesSerialize` PROP per class; `skipped.attributes` semantics per A2 §4.5 |
| G3 Terrain voxels (present classic; expanded blocked) | **A3 → B1-or-blocked** | SmoothGrid/PhysicsGrid byte-equal; `0x23`+MaterialColors counted-skipped, never faked |
| G4 Union/MeshData empty blobs (3 + 2,134 + 856) | This audit (honest-gaps list) | blobs remain empty-or-counted; no silent zero-fill |
| G5 UniqueId/HistoryId zeroed (143,838 values, 7.17% B) | This audit (honest-gaps list) | zeros acceptable; count before/after |
| G6 ModuleScript Source absent (44,873 = 28.41%) | This audit (honest-gaps list; fix already in flight, predates baseline) | post-fix file: ModuleScript Source non-empty count |
| G7 Asset refs ID-only (46 distinct `rbxassetid://`) | This audit (honest-gaps list) | typed props appear with G1; distinct-ID count rises |
| G8 Class absence (482/532 subset vs 316 file) | This audit (honest-gaps list) | absent list stays abstract/server-only dominated |

## Bugs found

- **ModuleScript Source is entirely absent** (44,873/44,873) in this baseline — the class was exported
  with only `Name`+`archivable`. (Known: predates the in-flight fix; quantified here as B3's baseline.)
- **Empty-name class in file:** one INST chunk has class name `""` (5 instances). Whatever produced it
  wrote a degenerate class row; Studio tolerance for this is unverified.
- **Zero `0x22` Content chunks despite 65 DB-mandated pairs** on present classes — the export-time
  writer omitted the type entirely (no fallback ContentId strings either).
- **7.17% of the file is zero UniqueIds** (143,838 values × 16 B; HistoryId accounts for half the
  414 props / half the values). `SourceAssetId` uniformly 0 too.
- **All SharedString mesh/CSG blobs collapse to index 0** (one empty arg): unions, MeshParts, Models —
  geometry-bearing props present-but-empty is worse than absent (looks intentional to a reader).
- **Terrain `Materials` empty while grids are populated** — inconsistent half-capture for one instance.

## Did not work well

- First walker crashed: I omitted the u32 `Class ID` prefix on INST/PROP chunks (spec §1.1 as summarized
  in serializer-design didn't surface it) — cost one background run; v2 used class-ID mapping and
  validated with 0 anomalies. Serializer-design §1 could name the Class-ID field explicitly.
- `git show HEAD:roblox/loader.lua` through PowerShell `Set-Content` collapsed newlines, breaking the
  482-class HEAD parse; recovered via working-tree 532 count + attribution.md's recorded 482.
- MIT DB `DataType` is `{Value:"Content"}` (not a `Content` key) — first matrix pass found 0 rows;
  corrected pass found the 65 pairs. Recorded so B3/A1 don't repeat it.
- Raw `rbxassetid://` regex over the whole buffer can false-positive inside script source text;
  distinct count (46) is labelled raw-scan, not PROP-attributed.

## Wishes

- B3 re-measure script (this walker, parameterized) committed under `scripts/` so before/after deltas
  are one command, not Temp archaeology.
- A Studio-written fixture `.rbxl` to pin `MaterialColors` (0x23-family) type ID + empty-class-name
  tolerance — both currently spec-silent.
- `serializer-design.md` §1.1 amended with the INST/PROP Class-ID fields and the DB `DataType.Value`
  shape, so the next walker writer doesn't rediscover them by crash.
- Export result JSON (counts per gap) embedded or sidecarred with future exports — G2's holder count
  is unrecoverable from binary alone, and shouldn't need a live client to recount.
