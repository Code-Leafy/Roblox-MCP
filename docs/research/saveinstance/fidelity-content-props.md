# Fidelity wave A1 — Content-typed properties (`0x22`) spec + loader design

- **Cell:** `roblox-mcp-8bybl8-mxvqij34pgf` (A1) · **Epic:** `roblox-mcp-8bybl8-mxvqij24r3f` · **Coordinator:** RedMountain
- **Status:** docs-only spec for B1 (single owner of `roblox/loader.lua`). No live-client contact was made for this cell.
- **Frozen contract this builds on:** `serializer-design.md` §2 (Tier 1 includes “Content `0x22` (URI forms only)”; Tier 2 deferred includes “Content Object/external refs”), §9 (result/`skipped` shape). Where this doc narrows §2, it does so without changing its tiers.
- **MIT sources (clean-room reuse, §8.2):** `rojo-rbx/rbx-dom@9b2a1d286a23f997e2f106b66132842b02408275` (MIT © 2018–2025 The Rojo Developers) — `docs/binary.md`, `docs/xml.md`, `rbx_dom_lua/src/database.json`, `rbx_binary/src/{serializer,deserializer}/state.rs`, `rbx_binary/src/core.rs`, `rbx_types/src/content.rs`, `rbx_dom_lua/src/content.rs`/`migration.rs` equivalents, `patches/*.yml`, and the `content-mixed` / `imagelabel-content` fixtures. Format facts only; no code, tables, or comments copied. `attribution.md` already lists this commit — B1 must add `state.rs`/`core.rs`/`content.rs` to its source list if it cites them.

Normative MUST/SHOULD/MAY = RFC 2119. “Scan-gated” = name proven present by the loader’s cached capability scan; a serializer path MUST NOT call an executor global the scan has not proved.

---

## 1. Complete Content-property inventory (from pinned `database.json`)

Method: every property whose `DataType.Value == "Content"` in the pinned DB, classified by `Kind.Canonical.Serialization`. Result: **100 direct Content definitions across 48 classes** — 88 `Serializes`, 1 `SerializesAs` (PackageLink), 10 `DoesNotSerialize`, 1 alias row (`PackageLink.PackageContentSerialize`, `Kind.Alias`, not a canonical definition).

### 1.1 Emit table — serialized Content props (89 wire rows, 43 classes)

Each row below is emitted **once**, as one binary `PROP` of type `0x22` under the *serialized* name. `None` default = DB `DefaultProperties` is `{"Content":"None"}` (62 props); `—` = no DB default (20 props); explicit URI defaults are spelled out because the captured-default optimisation (§3.4) must not mistake them for `None`.

| Class | Emitted `0x22` props (serialized name) | Notes |
|---|---|---|
| AdGui | FallbackImageContent `—` | |
| Animation | AnimationContent (None) | |
| AnimationPlayer | AnimationContent (None) | **not in SI_DB today** |
| AudioPlayer | AudioContent (None) | **not in SI_DB** |
| BackpackItem | TextureContent `—` | **not in SI_DB** (3 subclasses inherit) |
| BaseWrap | CageMeshContent `—`, HSRContent `—` (script=None), TemporaryCageMeshContent `—` **[hidden, NotScriptable]** | **not in SI_DB**; 3 subclasses inherit (WrapLayer, WrapTextureTransfer, …) |
| Beam | TextureContent (None) | in SI_DB ✓ |
| CharacterMesh | BaseTextureContent (None), MeshContent (None), OverlayTextureContent (None) | **not in SI_DB**; legacy sources are `Int64`, see §1.3 |
| ClickDetector | CursorIconContent (None) | **not in SI_DB** (1 subclass) |
| ColorCorrectionEffect | ColorLutContent (None) | in SI_DB ✓ |
| Decal | EmissiveMaskContent, MetalnessMapContent, NormalMapContent, RoughnessMapContent, TextureContent, TexturePackContent — all (None); TexturePackContent script=None | in SI_DB ✓ (6 rows today) |
| DragDetector | ActivatedCursorIconContent (None) | **not in SI_DB** |
| FileMesh | MeshContent (None), TextureContent (None) | **not in SI_DB**; `SpecialMesh` (super=FileMesh) inherits both — B1 must also add a `SpecialMesh` entry (super FileMesh, no own rows) or merged lookup falls back to Name/archivable only |
| Folder | ExplorerIconContent (None) | in SI_DB ✓ (inherited by GeneratedFolder/Workspace/WorldRoot via merge) |
| ImageButton | HoverImageContent, ImageContent, PressedImageContent (None) | in SI_DB ✓ |
| ImageHandleAdornment | ImageContent (`rbxasset://textures/SurfacesDefault.png`) | **not in SI_DB** |
| ImageLabel | ImageContent (None) | in SI_DB ✓ |
| InputBinding | **DisplayImage** (None) — name does *not* carry the `Content` suffix; emit verbatim | **not in SI_DB** |
| MaterialVariant | ColorMapContent, EmissiveMaskContent, MetalnessMapContent, NormalMapContent, RoughnessMapContent (None); TexturePackContent (None) **[hidden, NotScriptable]** | **not in SI_DB** |
| MeshPart | MeshContent (None, script=Read), TextureContent (None) | in SI_DB ✓ |
| Model | ExplorerIconContent (None) | in SI_DB ✓ (10 subclasses inherit) |
| Mouse | IconContent `—` | **not in SI_DB** (2 subclasses) |
| PackageLink | **PackageContentSerialize** `—` — wire name is the `SerializesAs` alias target; canonical `PackageContent` is `SerializesAs→PackageContentSerialize`, tags NotReplicated/ReadOnly, script=Read. Read name = `PackageContent` (§3.3) | **not in SI_DB**; see §1.4 flag |
| Pants | PantsTemplateContent (None) | **not in SI_DB** |
| PartOperation | Content (None) **[hidden, NotScriptable]** | in SI_DB ✓ as `{"Content","22",1}`; inherited by Intersect/Negate/UnionOperation |
| ParticleEmitter | DetailContent (`rbxassetid://114817445425875`), TextureContent (`rbxasset://textures/particles/sparkles_main.dds`), WarpContent (`rbxassetid://136564188360271`) | in SI_DB ✓ |
| ParticleEmitter2D | DetailContent, TextureContent, WarpContent — same defaults as ParticleEmitter; Detail/Warp tagged NotBrowsable | **not in SI_DB** |
| ScreenshotHud | CameraButtonIconContent `—` | **not in SI_DB** |
| ScrollingFrame | BottomImageContent (`rbxasset://textures/ui/Scroll/scroll-bottom.png`), MidImageContent (`…/scroll-middle.png`), TopImageContent (`…/scroll-top.png`) | in SI_DB ✓ |
| Shirt | ShirtTemplateContent (None) | **not in SI_DB** |
| ShirtGraphic | TextureContent (None) | **not in SI_DB**; legacy source is `Graphic` (§1.3) |
| Sky | MoonTextureContent (`rbxasset://sky/moon.jpg`), SkyboxBackContent (`rbxasset://textures/sky/sky512_bk.tex`), SkyboxDownContent (`…_dn.tex`), SkyboxFrontContent (`…_ft.tex`), SkyboxLeftContent (`…_lf.tex`), SkyboxRightContent (`…_rt.tex`), SkyboxUpContent (`…_up.tex`), SunTextureContent (`rbxasset://sky/sun.jpg`) | in SI_DB ✓ (8 rows). Eight *separate* props — there is no Sky “array type” (§2.3) |
| Sound | AudioContent (None) | in SI_DB ✓ |
| SurfaceAppearance | ColorMapContent, EmissiveMaskContent, MetalnessMapContent, NormalMapContent, RoughnessMapContent, TexturePackContent (None; TexturePack script=None) | **not in SI_DB** |
| TerrainDetail | ColorMapContent, EmissiveMaskContent, MetalnessMapContent, NormalMapContent, RoughnessMapContent (None); TexturePackContent **[hidden, NotScriptable]** | **not in SI_DB** (TerrainDetail has no other SI_DB presence) |
| TextDocument | TextContent (None) | **not in SI_DB** |
| Trail | TextureContent (None) | in SI_DB ✓ |
| UIDragDetector | ActivatedCursorIconContent, CursorIconContent (None) | in SI_DB ✓ |
| UserInputService | MouseIconContent `—` | in SI_DB ✓ |
| VideoFrame | VideoContent (None) | in SI_DB ✓ |
| VideoPlayer | VideoContent (None) | **not in SI_DB** |
| WrapLayer | NonUniformScaleContent, ReferenceMeshContent, RotateUniformScaleContent, UniformScaleContent (None); TemporaryReferenceMeshContent **[hidden, NotScriptable]** | **not in SI_DB** (super BaseWrap) |
| WrapTextureTransfer | ReferenceCageMeshContent (None) | **not in SI_DB** (super BaseWrap) |

Classes with **no** serialized Content prop (all their Content rows are `DoesNotSerialize`, §1.2): AdPlacement, Clothing, InputActionLabel, PluginToolbarButton, VideoSampler. These 5 MUST NOT gain `0x22` rows.

**SI_DB gap for B1:** 28 of the 48 inventory classes are absent from today’s generated chunk (532 classes, 39 own `0x22` rows in 19 classes; 51 merged `0x22` props across 26 classes). Subtracting the 5 all-excluded classes, B1’s generator must add **23 classes** (AnimationPlayer, AudioPlayer, BackpackItem, BaseWrap, CharacterMesh, ClickDetector, DragDetector, FileMesh + SpecialMesh stub, ImageHandleAdornment, InputBinding, MaterialVariant, Mouse, PackageLink, Pants, ParticleEmitter2D, ScreenshotHud, Shirt, ShirtGraphic, SurfaceAppearance, TerrainDetail, TextDocument, VideoPlayer, WrapLayer, WrapTextureTransfer) with their *full* serialized prop lists (not Content rows only — a Content-only stub would silently drop every other prop of those classes). Current chunk is 59,993 B of the 81,920 B gate (headroom 21,927 B); estimated addition ≈8–12 KiB. If regeneration exceeds the gate, B1 MUST escalate to the coordinator — never silently drop rows to fit.

### 1.2 Excluded rows (`DoesNotSerialize`, 10) — MUST NOT be emitted

`AdPlacement.RewardImageContent`, `Clothing.Outfit1Content`, `Clothing.Outfit2Content`, `Decal.ColorMapContent`, `Decal.LocalizedTextureContent`, `ImageButton.LocalizedImageContent`, `ImageLabel.LocalizedImageContent`, `InputActionLabel.ResolvedImageContent`, `PluginToolbarButton.IconContent`, `VideoSampler.VideoContent`. (Most are NotReplicated/ReadOnly derived values.)

### 1.3 Legacy overlap resolution — never emit twice (the core rule)

The DB marks legacy props `Migrate{To, Migration}` where `Migration` is `ContentIdToContent` (66 props) or `Int64ToContent` (3 props, CharacterMesh only: `BaseTextureId→BaseTextureContent`, `MeshId→MeshContent`, `OverlayTextureId→OverlayTextureContent`). Verified: **69 migrations, 69 distinct targets, no target has more than one legacy source.**

Rule (generator-enforced, runtime-visible):
1. For every migration pair, emit **exactly one** `PROP`: name = target, type `0x22`. The legacy prop (`Decal.Texture`, `Sound.SoundId`, `Sky.SkyboxBk`, …) MUST NOT appear as its own `PROP` (not as `0x01`, not as `0x22`).
2. Migration semantics (MIT `migration.rs`): `""` → `Content::none()`; any nonempty string → `Content::from_uri(that string)` **verbatim** (no scheme validation, no trimming). `Int64ToContent`: `0` (or negative) → `none()`; `n > 0` → `from_uri("rbxassetid://" .. n)`.
3. One migration targets a `DoesNotSerialize` prop: `Decal.ColorMap → ColorMapContent` (DNS). It emits **nothing** — neither side. (68 of 69 migrations feed a serialized target; PackageLink’s target is the `SerializesAs` case, §1.4.)
4. Runtime read priority on a live instance (§3.2) mirrors this: read the *Content* prop first; only if that read fails/yields a non-Content, non-string value, fall back to the legacy name. The wire format never changes either way.

Migration pairs in full (legacy → target): AdGui.FallbackImage→FallbackImageContent · Animation.AnimationId→AnimationContent · AudioPlayer.Asset→AudioContent · BackpackItem.TextureId→TextureContent · BaseWrap.CageMeshId→CageMeshContent, BaseWrap.HSRAssetId→HSRContent, BaseWrap.TemporaryCageMeshId→TemporaryCageMeshContent · Beam.Texture→TextureContent · CharacterMesh.{BaseTextureId,MeshId,OverlayTextureId}→{BaseTextureContent,MeshContent,OverlayTextureContent} (Int64) · ClickDetector.CursorIcon→CursorIconContent · Decal.ColorMap→ColorMapContent (dropped, DNS), Decal.MetalnessMap→MetalnessMapContent, Decal.NormalMap→NormalMapContent, Decal.RoughnessMap→RoughnessMapContent, Decal.Texture→TextureContent · DragDetector.ActivatedCursorIcon→ActivatedCursorIconContent · FileMesh.MeshId→MeshContent, FileMesh.TextureId→TextureContent · ImageButton.{HoverImage,Image,PressedImage}→{HoverImageContent,ImageContent,PressedImageContent} · ImageHandleAdornment.Image→ImageContent · ImageLabel.Image→ImageContent · MaterialVariant.{ColorMap,MetalnessMap,NormalMap,RoughnessMap,TexturePack}→{…Content} · MeshPart.MeshId→MeshContent, MeshPart.TextureID→TextureContent · Mouse.Icon→IconContent · PackageLink.PackageId→PackageContent (→ wire PackageContentSerialize) · Pants.PantsTemplate→PantsTemplateContent · PartOperation.AssetId→Content · ParticleEmitter.Texture→TextureContent · ScreenshotHud.CameraButtonIcon→CameraButtonIconContent · ScrollingFrame.{BottomImage,MidImage,TopImage}→{…Content} · Shirt.ShirtTemplate→ShirtTemplateContent · ShirtGraphic.Graphic→TextureContent · Sky.{MoonTextureId→MoonTextureContent, SkyboxBk→SkyboxBackContent, SkyboxDn→SkyboxDownContent, SkyboxFt→SkyboxFrontContent, SkyboxLf→SkyboxLeftContent, SkyboxRt→SkyboxRightContent, SkyboxUp→SkyboxUpContent, SunTextureId→SunTextureContent} · Sound.SoundId→AudioContent · SurfaceAppearance.{ColorMap,MetalnessMap,NormalMap,RoughnessMap,TexturePack}→{…Content} · TerrainDetail.{ColorMap,MetalnessMap,NormalMap,RoughnessMap,TexturePack}→{…Content} · Trail.Texture→TextureContent · UIDragDetector.{ActivatedCursorIcon,CursorIcon}→{…Content} · UserInputService.MouseIcon→MouseIconContent · VideoFrame.Video→VideoContent · WrapLayer.ReferenceMeshId→ReferenceMeshContent, WrapLayer.TemporaryReferenceId→TemporaryReferenceMeshContent.

**Non-migration ContentId props (9)** — these are *not* Content targets; emit per their own canonical serialization only, never as `0x22`: `BaseScript.LinkedSource` (Serializes, Deprecated), `ModuleScript.LinkedSource` (Serializes, Deprecated), `FloorWire.Texture` (Serializes), `Decal.TexturePack` (Serializes) — see flag below — and the `DoesNotSerialize` four: `Clothing.Outfit1/Outfit2`, `MeshPart.MeshID` (deprecated alias-era name; distinct from migrating `MeshPart.MeshId`), `PluginToolbarButton.Icon`, plus alias row `PackageLink.PackageIdSerialize` (excluded; wire name is PackageContentSerialize, §1.4).

> **FLAG — `Decal.TexturePack` vs `TexturePackContent`:** in the pinned DB *both* serialize (`TexturePack` as ContentId `0x01`, `TexturePackContent` as Content `0x22`). Emitting both would violate the never-twice rule for one asset. B1 MUST check `patches/decal.yml` at implementation time; pending that check the default is: **suppress the `0x01` string row when the `0x22` row is present** (today’s SI_DB emits both — `{"TexturePack","01"}` + `{"TexturePackContent","22"}` — which is precisely the double-emit this spec forbids). Record the patch evidence in the B1 commit message.

### 1.4 PackageLink alias

`PackageContent` canonical serialization is `SerializesAs(PackageContentSerialize)`; `PackageContentSerialize` is a hidden alias row (`AliasFor=PackageContent`). Per MIT `find_serialized_from_canonical`, the wire `PROP` name is the alias target. SI_DB row (compact format, §3.3): `{"PackageContentSerialize","22","PackageContent",1}` — serial = wire name, readName = canonical live prop, hidden flag set so the existing `hiddenFn` fallback can try the serialize name if the canonical read fails. B1 must verify against a live PackageLink in B3 (cannot be verified docs-only).

---

## 2. Exact `0x22` binary encoding

Verified against MIT `rbx_binary` serializer+deserializer `state.rs` (Content block) and `core.rs` interleaving helpers, and the `content-mixed`/`imagelabel-content` fixtures (values `None`, `Uri:"rbxasset://textures/SpawnLocation.png"`).

### 2.1 Column layout (per `PROP` chunk, after classId + property name + type byte `0x22`)

A `PROP` column always has one value per instance of the class, in referent order. For Content the payload is **four fields**:

| # | Field | Encoding |
|---|---|---|
| 1 | `SourceTypes[N]` | `N` i32s (N = class instance count), each zigzag-transformed (`(v<<1)^(v>>31)`, i.e. `0→0, 1→2, 2→4`) and written as 4-byte **big-endian, byte-lane interleaved** (all byte-0s, then all byte-1s, … — reuse existing `siI32BETransformed` + `siInterleave(list,4)`). Values: `0=None`, `1=Uri`, `2=Object`. |
| 2 | URI list | `u32` LE **count of Uri values only** (not N), then each URI as a String (`u32` LE byte length + UTF-8 bytes), in instance order, skipping None/Object values. |
| 3 | Object list | `u32` LE **count of Object values only**, then referents delta-accumulated from 0, zigzag-transformed, byte-interleaved BE (`write_referent_array`). **Our writer always writes count 0 here** (no Object values are ever emitted, §2.4) — zero bytes follow. |
| 4 | External list | `u32` LE count, **always 0** from our writer. (The MIT deserializer reads+discards `count×4` bytes if nonzero; we never produce it.) |

Single-value sanity: N=1 None → SourceTypes `00 00 00 00`; fields 2–4 are three zero u32s → 16 zero bytes total. N=1 Uri → `00 00 00 02` + count `01 00 00 00` + string + `00 00 00 00` + `00 00 00 00`.

### 2.2 Empty vs null — there is no distinct null in binary

Binary `0x22` has exactly three source kinds. **Empty string, legacy `""`, `Content.none`, and a Uri of `""` all normalize to `None` (source 0, no URI entry)** — this matches MIT migration (`"" → Content::none()`) and `Content::from_uri("")`. There is no “null URI” wire state; B1 MUST NOT emit a zero-length URI string with source=Uri. (XML differs syntactically, §2.5.)

### 2.3 Sky multi-face — eight columns, interleaving is per-column

Sky is not an array type: each face is its own `PROP 0x22` column (`MoonTextureContent`, `SkyboxBack…UpContent`, `SunTextureContent`), each with N = number of Sky instances (normally 1). Byte-lane interleaving therefore appears *within* a column only when N>1 (e.g. two Sky instances, both Uri: SourceTypes bytes `00 00 00 00 00 00 02 02`). B1’s encoder gets this for free from field 1; no Sky-specific code path is permitted.

### 2.4 Object/external degrade (counted, never emitted)

`Content` values with `SourceType == Object` (referencing a live Instance/asset object) and any external reference **MUST degrade to `None`** (source 0, no URI entry, ObjectCount/ExternalCount stay 0) and MUST be counted per value in `skipped.tier2Deferred.content` (§4). Rationale: MIT’s own writer emits referent `-1` for unmapped objects and its Lua binding errors on Object serialization; `docs/xml.md` says Object “MAY be ignored by implementors until it's relevant”. Degrading to `None` keeps the file valid; the counter keeps it honest (`complete=false`).

### 2.5 XML form (diagnostic mode)

Per MIT `docs/xml.md`, type `0x22` Content is `<Content name="X"><uri>…</uri></Content>`, `<Content name="X"><null></null></Content>`, or `<Content name="X"><Ref>referent</Ref></Content>` (Object). **Today’s loader writes `<ContentId><url>/<null>` for type 22 — that is the legacy ContentId element and is wrong for `0x22` props; B1 must fix `siXmlProp`’s `"22"` branch to emit `<Content>`/`<uri>`/`<null>`** (Object-degraded values emit `<null></null>` + count). The `<ContentId>` element remains correct only for genuine `0x01` ContentId props.

---

## 3. Loader integration design (≤200-local cap)

All changes live inside the existing serializer closure in `roblox/loader.lua`; **exactly one new closure local** (`siContentNormalize`). No new globals, no new helpers at main-chunk scope — the `test("serializer is closure-wrapped; main-chunk locals stay under the 200 cap")` pin must stay green untouched.

### 3.1 Normalizer — the single dispatch point

```lua
-- siContentNormalize(v, ctx) -> string   -- "" = None, nonempty = URI (verbatim)
--   typeof(v)=="Content": pcall-read v.SourceType
--       None  -> ""
--       Uri   -> pcall-read v.Uri; nonempty string -> verbatim; "" -> ""
--       Object-> ctx.skipped.tier2Deferred.content += 1; return ""
--       unreadable/unknown -> ctx.skipped.typeMismatch += 1; return ""
--   type(v)=="string" (legacy ContentId read): "" -> ""; else verbatim (§1.3 rule 2)
--   type(v)=="number" (Int64 legacy, CharacterMesh): >0 -> "rbxassetid://"..floor(v); else ""
--   anything else: ctx.skipped.typeMismatch += 1; return ""
```

Rules:
- **Scan-gated, typeof-only presence:** `.SourceType`/`.Uri` field reads happen *only* when `typeof(v) == "Content"`. Before first use, the capability scan must have proved the Content datatype surface (presence tier = `typeof` reads only per repo rule 6 — never construct/fire anything to “test” it). If the scan has *not* proved Content support, the normalizer treats Content userdata as `typeMismatch` (counted, `""`) — it must not error the export.
- `Enum.ContentSourceType` comparison: prefer comparing the pcall-read `SourceType` via its `.Name` string (`"None"/"Uri"/"Object"`) inside pcall; do **not** index `Enum.ContentSourceType` unguarded (absent on old clients). Any pcall failure → counted degrade, never a throw.
- **URI handling is verbatim-opaque:** `asset://`, `rbxasset://`, `rbxassetid://`, `rbxthumb://`, `http://`, `https://`, and any other nonempty string pass through byte-identical (MIT `Uri(String)` is opaque; migration rule §1.3.2). No trimming, no scheme-rejection, no case folding. Deterministic empty handling: `""` → None everywhere (§2.2). (Counting unknown schemes was considered and rejected — it would invent a counter the frozen §9 shape doesn’t have; verbatim+valid-file beats strictness here.)
- Numbers: accepted only through the Int64-migration semantics above; a number arriving on any other `0x22` prop takes the same path (harmless, deterministic) rather than a per-prop allowlist in the loader.

### 3.2 Wiring into existing machinery (no new loops)

1. `siZeroForType`: add `"22" → ""` branch (today it falls through to `""` *string* default — correct value, wrong reason; make it explicit so the column invariant is obvious).
2. In `readColumnValue` (the per-value read loop in `siRunBuiltin`): after a successful read and **before** `siValueMatches`/captured comparison, if `typeId=="22"` then `v = siContentNormalize(v, ctx)`. Normalizing before the captured-default comparison is what makes URI-valued defaults (Sky faces, ParticleEmitter Detail/Warp, ScrollingFrame) compare deterministically.
3. `siValueMatches`: `"22"` accepts `typeof=="Content"` or string or number (defensive; post-normalization values are always strings).
4. `siReadPropValue` unchanged: it already reads `inst[readName]` under pcall and falls back to `ctx.hiddenFn` (`gethiddenproperty`) when the row is hidden-flagged. Legacy-name fallback (§1.3.4) is *not* a second read in the loop: if the Content read yields a value the normalizer rejects (`typeMismatch`), B1 MAY retry once with the legacy name from a generator-emitted readName alternate — but only via the existing hidden-fallback slot, keeping one dispatch. Default for B1 v1: **no retry** (Content props exist on all supported clients that expose the new props at all); record as deferred if B3 shows a gap.
5. `siEncodeColumn`: add one `"22"` branch (before the generic string `else`, which today wrongly emits `siStrBytes("")` per value — a corrupt `0x22` layout if the Tier-2 skip were simply removed):
   ```lua
   elseif typeId == "22" then
     local trans, uris = {}, {}
     for i = 1, #values do
       local s = values[i] or ""
       trans[i] = siI32BETransformed(s == "" and 0 or 1)
       if s ~= "" then uris[#uris+1] = s end
     end
     local parts = { siInterleave(trans, 4), siU32LE(#uris) }
     for i = 1, #uris do parts[#parts+1] = siStrBytes(uris[i]) end
     parts[#parts+1] = siU32LE(0)  -- ObjectCount (degraded upstream, §2.4)
     parts[#parts+1] = siU32LE(0)  -- ExternalCount
     return table.concat(parts)
   ```
   Reuses existing `siI32BETransformed`/`siInterleave`/`siU32LE`/`siStrBytes` — zero new byte helpers.
6. Binary emission loop: delete the whole-prop Tier-2 skip (`if typeId=="22" then tier2Deferred.content += #info.refs … skip`). `0x22` columns now emit like every other type; `propsWritten` counts them normally. The `prop_count_mismatch` invariant (values == refs) is unchanged and now actually exercised for Content.
7. XML branch: delete the `+1`-per-prop skip; emit via fixed `siXmlProp` (§2.5). (Today XML counts +1/row while binary counts +N/column — the inconsistency disappears; both now count only degraded Object values, per value.)
8. `skipped` init: initialise `tier2Deferred.content = 0` explicitly so the §9 result shape is stable even with no Content props. `complete=false` condition (line ~10098: `tier2Deferred.content > 0`) is **unchanged**.

### 3.3 SI_DB rows B1’s generator must produce

Compact row format is unchanged: `{serial, typeHex(, readName|1(, 1)?)}` (len-3 string = readName, len-3 `1` = hidden, len-4 = readName+hidden).
- Serialized Content props (§1.1) → `{Name,"22"}`; hidden ones (BaseWrap.TemporaryCageMeshContent, MaterialVariant.TexturePackContent, TerrainDetail.TexturePackContent, WrapLayer.TemporaryReferenceMeshContent, PartOperation.Content already present) → `{Name,"22",1}`.
- PackageLink → `{"PackageContentSerialize","22","PackageContent",1}` (§1.4).
- Migration sources (69), DNS rows (10), alias rows (`PackageContentSerialize` as canonical, `PackageIdSerialize`) → **no rows**. `Decal.TexturePack` `0x01` row → suppressed per §1.3 flag pending patch check.
- The generator script (`scripts/gen-saveinstance-db.mjs`) is **not in the repo today** (only `bench-bridge.mjs` is tracked) — B1 must land it; its output chunk keeps the existing provenance comment + 80 KiB gate test.

### 3.4 Captured defaults

The existing “all values equal → captured” optimisation in `readColumnValue` works unchanged once values are normalized strings. DB defaults that are explicit URIs (§1.1) mean a fresh Sky/ParticleEmitter column is *not* all-`""`; B1 must not special-case it — captured comparison against the first normalized value handles it. Props with no DB default (`—`, 20 of them) rely on the same mechanism; B3 verifies on a live place.

---

## 4. Exact skipped-counter contract for B1

**No new counter names.** The frozen §9 shape is preserved; semantics of the existing `content` bucket change from “whole prop deferred” to “values degraded”, which B1 must note in the result-shape test.

| Counter | Increment rule for `0x22` |
|---|---|
| `skipped.tier2Deferred.content` | **+1 per value** whose live `Content.SourceType == Object` (degraded to None, §2.4). Binary and XML identical. Initialised `0`. |
| `skipped.typeMismatch` | +1 per value where normalization fails: Content userdata present but `SourceType`/`Uri` pcall-read fails or enum name unknown; or read value is neither Content/string/number. Value falls back to `""` (None). |
| `skipped.propReadFailed` / `skipped.hiddenReadFailed` | Unchanged existing rules (read of `inst[readName]`, then hidden fallback). A failed read yields `""` and counts **here only** — never double-counted in `tier2Deferred.content`. |
| `complete` | `false` iff `tier2Deferred.content > 0` (existing condition, unchanged) or terrain/union/attribute losses. Pure-URI/None Content exports are `complete=true`. |

Worked examples B1’s tests must pin: (a) column `[Uri, Object, None]` → bytes as V8 (§5), `tier2Deferred.content=1`, `complete=false`; (b) column of 3 URIs → `tier2Deferred.content=0`, prop counted in `propsWritten`; (c) hidden `PartOperation.Content` read failing both paths → `hiddenReadFailed=1`, `tier2Deferred.content` unchanged, column emits all-None.

Removed behaviour (test must assert absence): binary `tier2Deferred.content += #info.refs` whole-prop skip; XML `+= 1` per-prop skip. `grep` pins: no `tier2Deferred.content = … + #info.refs` remains.

---

## 5. Hex test vectors (column payloads; PROP framing shown once)

Computed with a reference encoder implementing §2.1 exactly (zigzag BE lane-interleave, u32LE counts, `u32LE len + bytes` strings). B1’s Lua must reproduce these byte-for-byte; add them to `test/saveinstance-loader.test.ts` as golden strings (the Lua side is exercised via the static-pin style already used there, plus B3 live round-trip).

| ID | Values (instance order) | Column hex |
|---|---|---|
| V1 single None (= empty legacy `""`, = empty Uri, = Object-degraded) | `[""]` | `00000000000000000000000000000000` (16 B) |
| V2 single Uri `rbxasset://textures/SpawnLocation.png` (37 B) | `[spawn]` | `00000002 01000000 25000000 72627861737365743a2f2f74657874757265732f537061776e4c6f636174696f6e2e706e67 00000000 00000000` |
| V3 single Uri `rbxassetid://123` (16 B) | `[id123]` | `000000020100000010000000726278617373657469643a2f2f3132330000000000000000` |
| V4 single Uri `https://example.com/a.png` (25 B) | `[https]` | `00000002010000001900000068747470733a2f2f6578616d706c652e636f6d2f612e706e670000000000000000` |
| V5 `[None, Uri spawn]` (N=2 lane-interleave: source bytes `00 00 00 00 00 00 00 02`) | `["",spawn]` | `0000000000000002010000002500000072627861737365743a2f2f74657874757265732f537061776e4c6f636174696f6e2e706e670000000000000000` |
| V6 `[Uri gui, Uri spawn, None]` (gui = `rbxasset://textures/ui/GuiImagePlaceholder.png`, 46 B) | `[gui,spawn,""]` | `000000000000000000020200020000002e00000072627861737365743a2f2f74657874757265732f75692f477569496d616765506c616365686f6c6465722e706e672500000072627861737365743a2f2f74657874757265732f537061776e4c6f636174696f6e2e706e670000000000000000` |
| V7 `[Uri "rbxasset://a", Uri "rbxassetid://9"]` | `[a,id9]` | `0000000000000202020000000c00000072627861737365743a2f2f610e000000726278617373657469643a2f2f390000000000000000` |
| V8 `[Uri "rbxasset://a", Object→None, Uri "rbxassetid://9"]` (= V7 with middle source 0 and **no** middle URI; `tier2Deferred.content=1`) | `[a,OBJECT,id9]` | `000000000000000000020002020000000c00000072627861737365743a2f2f610e000000726278617373657469643a2f2f390000000000000000` |
| V9 CharacterMesh Int64 `1337` → `"rbxassetid://1337"` (17 B) | `[id1337]` | `000000020100000011000000726278617373657469643a2f2f313333370000000000000000` |
| V10 three Nones | `["","",""]` | `000000000000000000000000000000000000000000000000` (24 B) |

**Sky defaults (N=1 per prop, 8 separate columns):** MoonTextureContent `rbxasset://sky/moon.jpg` (23 B) → `00000002010000001700000072627861737365743a2f2f736b792f6d6f6f6e2e6a70670000000000000000`; SkyboxBackContent `rbxasset://textures/sky/sky512_bk.tex` (37 B) → `00000002010000002500000072627861737365743a2f2f74657874757265732f736b792f736b793531325f626b2e7465780000000000000000`; SkyboxDown/Front/Left/Right/Up follow the identical shape with `_dn/_ft/_lf/_rt/_up` (37 B each); SunTextureContent `rbxasset://sky/sun.jpg` (22 B) → `…16000000…73756e2e6a7067…00000000 00000000` (full: `00000002010000001600000072627861737365743a2f2f736b792f73756e2e6a70670000000000000000`).

**Full framed `PROP` chunk example** (classId 0 = Decal, `TextureContent`, V5 values): chunk header `50524f50` (`PROP`) + compLen `00000000` + uncompLen `54000000` (84) + reserved `00000000`, then data = classId `00000000` + name string `0e00000054657874757265436f6e74656e74` (`TextureContent`, 14 B) + type byte `22` + V5 column:
`50524f50000000005400000000000000000000000e00000054657874757265436f6e74656e74220000000000000002010000002500000072627861737365743a2f2f74657874757265732f537061776e4c6f636174696f6e2e706e670000000000000000` (100 B total).

**XML vectors:** None → `<Content name="TextureContent"><null></null></Content>`; V2 Uri → `<Content name="TextureContent"><uri>rbxasset://textures/SpawnLocation.png</uri></Content>`; Object-degraded → `<null></null>` form + `tier2Deferred.content=1`.

---

## 6. B1 checklist (traceable to pins)

1. Generator: land `scripts/gen-saveinstance-db.mjs`; emit §1.1 rows + 23 missing classes (§1.1 gap note); exclude §1.2/§1.3 rows; PackageLink len-4 row (§1.4); resolve Decal.TexturePack flag (§1.3) from `patches/decal.yml` and record evidence. DB ≤80 KiB gate test green.
2. Loader: `siContentNormalize` (1 new closure local), `siZeroForType`/`siValueMatches` `"22"` branches, normalize-before-compare in `readColumnValue`, `siEncodeColumn` `"22"` branch, delete binary+XML Tier-2 skips, fix `siXmlProp` `<Content>` element, init `tier2Deferred.content=0`. Local-cap + protocol-14 pins untouched.
3. Tests: golden vectors V1–V10 + Sky + framed chunk (§5); counter examples (§4 a–c); absence pins for whole-prop skip; spot-check DB rows (Sky×8, SurfaceAppearance×6, FileMesh×2, PackageLink alias row, no migration-source rows).
4. B3 (not B1): live round-trip — export a place with Decal/Sky/ParticleEmitter/Sound Content props, re-import in Studio, confirm faces/textures/audio survive; probe PackageLink wire name and `SourceType.Name` availability on the target executor.

---

## Bugs found

1. **Loader drops every `0x22` column today** — binary branch counts `tier2Deferred.content += #info.refs` and skips the whole prop (loader ~9984); XML branch counts `+1` per prop row (~9928). The two counts disagree with each other, and neither matches the per-value contract in §4. Any place using Decal/ImageLabel/Sound/Sky Content silently loses those assets while reporting only an aggregate count.
2. **`siEncodeColumn` has no `"22"` branch** — it falls into the generic string `else` emitting `siStrBytes("")` per value. Merely deleting the Tier-2 skip (the obvious one-line “fix”) would emit corrupt files. `siValueMatches("22")` also returns `true` unconditionally today.
3. **`siXmlProp` writes the wrong element for type 22**: `<ContentId><url>` is the legacy ContentId shape; `0x22` Content is `<Content><uri>` per MIT `xml.md` (§2.5). XML exports of Content props are malformed even where they emit.
4. **SI_DB is missing 23 serialized-Content classes** (§1.1), incl. FileMesh/SpecialMesh and SurfaceAppearance — instances of those classes currently export with only the unknown-class fallback props, losing *all* their non-Name properties, not just Content.
5. **`Decal.TexturePack` double-emit**: today’s chunk contains both `{"TexturePack","01"}` and `{"TexturePackContent","22"}` for one asset (§1.3 flag).
6. **Generator script absent from repo**: the chunk header cites `scripts/gen-saveinstance-db.mjs`, but only `scripts/bench-bridge.mjs` is tracked — the DB cannot be regenerated/reviewed from a clean checkout.
7. **`MIT binary.md` is ambiguous for Content** (“Array(Enum)” without layout detail); the normative layout had to be recovered from `rbx_binary` source. Worth an upstream docs fix (see Wishes).

## Did not work well

- PowerShell `node -e` quoting repeatedly mangled regex/quote-heavy one-liners (corrupted `inventory.txt` patterns, `||` parse errors). Moving analysis into temp script files (`analyze.js`/`coverage.js`/`vectors.js` under the approved temp dir) worked reliably and is the pattern to reuse.
- The pinned DB’s 20 Content props with **no default** and 73 ContentIds with no default make captured-default reasoning awkward docs-only; the spec leans on the existing runtime captured mechanism instead of DB defaults (§3.4) — B3 must confirm on a live place.
- `EncodedValue.lua` (rbx_dom_lua) proves the `SourceType`/`Uri` field names and `Content.none`/`Content.fromUri` constructors exist in *that* binding, but it is not evidence about any specific executor client — hence the pcall+`.Name` defensive design (§3.1) rather than a direct `Enum.ContentSourceType` comparison.

## Wishes

- A **live probe** (B3) on the target executor: `typeof(Content.none)`, `v.SourceType.Name`, `v.Uri` for None/Uri/Object values, and a PackageLink instance to confirm the `PackageContentSerialize` wire name — none of this is provable docs-only, and the normalizer’s fallback chain is designed to be verified against it.
- **Studio round-trip** of vectors V2/V6 and a real Sky (8 faces) to confirm Studio accepts uncompressed `0x22` columns with ObjectCount/ExternalCount = 0.
- Upstream MIT docs fix: spell out the §2.1 four-field Content layout in `docs/binary.md`.
- Commit the DB generator (Bugs #6) so future fidelity waves (attributes, terrain) regenerate instead of hand-editing the chunk.
