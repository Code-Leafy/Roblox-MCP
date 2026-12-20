# AttributesSerialize — binary blob spec + loader capture design (A2)

- **Cell:** `roblox-mcp-8bybl8-mxvqij3fz37` (A2; resolved via `hive_cells` on the fidelity epic — the
  spawn prompt's garbled IDs were not used) ·
  **Epic:** `roblox-mcp-8bybl8-mxvqij24r3f` (fidelity) · **Coordinator:** RedMountain · **Worker:** A2-AttributesSerialize
- **Scope:** docs-only spec/design. No tracked edits, no live client contact. Consumer: **B1** (single owner of `roblox/loader.lua`).
- **Inputs:** `serializer-design.md` §2 (Tier-2 deferral of binary attributes, lines 201–206), §8 (MIT pins);
  `github-survey.md` §2–§4 (USSI lineage = ideas only). Current loader state spot-checked at lines cited below.

## Sources (MIT, pinned — clean-room from AGPL USSI)

All format facts are from `rojo-rbx/rbx-dom` @ **`9b2a1d286a23f997e2f106b66132842b02408275`** (the §8.2 pin
`9b2a1d2`, full SHA taken from the generated header in `roblox/loader.lua:8658`):

| Source | What it proves |
|---|---|
| `docs/attributes.md` | The attribute blob format itself (see correction below — this file, not `binary.md`, is the spec) |
| `docs/binary-strings.md` §"AttributeSerialized" | `Instance.AttributesSerialize` is a `BinaryString` blob; in binary files encoded as `String` |
| `docs/binary.md` §String (0x01), §PROP | Outer PROP framing: `u32` length + bytes per value |
| `rbx_dom_lua/src/database.json`, `Instance.Attributes` / `AttributesSerialize` | Canonical prop `Attributes` (DataType `Attributes`, Custom, Hidden/NotReplicated/NotScriptable/ReadOnly) `SerializesAs: "AttributesSerialize"`; alias `AttributesSerialize` has DataType `BinaryString` |
| `patches/instance.yml:38–48` | Same mapping as a generation patch |
| `rbx_types/src/attributes/{mod,type_id,reader,writer}.rs` | Executable reference: inner type IDs, sorted `BTreeMap` order, empty-map = zero bytes, `UnsupportedVariantType` for everything else |
| `rbx_binary/src/{types.rs,serializer/state.rs:1015,deserializer/state.rs:489}` | Outer PROP type is `String (0x01)`; empty blob written as `""`; decode-failure falls back to `BinaryString` |
| `rbx_xml/src/types/attributes.rs`, `rbx_xml/src/tests/basic.rs:111` | XML form is `<BinaryString name="AttributesSerialize">base64(blob)</BinaryString>` |
| `RobloxAPI/rbxattr@0611643/spec.md` (referenced by `rbx_types` mod.rs) | Older "Version 0" statement; subset of `attributes.md` (no Int32/CFrame/EnumItem/Font) |

> **Correction to the task premise:** there is **no AttributesSerialize chunk** and `binary.md` has no
> Attributes section at all. Its type table jumps `Font 0x20 → Content 0x22` (the gap `0x21` is
> `SecurityCapabilities` in `rbx_binary/src/types.rs:44`, also undocumented there). Attributes ride in an
> ordinary per-class `PROP` chunk of type `String`, whose per-instance value is a self-contained blob.

## Decision summary for B1

1. Add prop `{"AttributesSerialize","01"}` to **every** class at the `siMergedProps` merge layer
   (the generated `SI_DB` excludes it — `Instance` entry, `loader.lua:8858`, has only
   archivable/HistoryId/Name/DefinesCapabilities/SourceAssetId/UniqueId).
2. Special-case it in `readColumnValue` (next to the `Source` case, `loader.lua:9813`): binary → blob
   string with type `"01"`; XML → same blob with eff-type `"1d"` (existing `<BinaryString>`+base64 branch,
   `loader.lua:9669`). Never read `inst.AttributesSerialize` directly (NotScriptable — would zero-fill).
3. Capture via public `inst:GetAttributes()` only, `pcall` per instance and per attribute; sorted-name
   deterministic encoding; zero attributes → `""` with no extra allocation; unsupported values skipped
   and counted, never aborting the export.
4. Delete the enumeration-time counting call (`loader.lua:9772–9777`) — the encoder owns counting now.

---

## 1. Where the blob lives: INST/PROP stream placement

Binary file order is unchanged (serializer-design §1.1: header → META? → SSTR? → per class `INST` + `PROP`s → PRNT → END):

- **One `PROP` chunk per class**, named `AttributesSerialize`, **Type ID `0x01` (String)** — confirmed by
  the rbx_binary snapshot (`prop_type: String`, values `""` for attribute-less instances).
- **Value count = instance count of the class** (the PROP invariant, serializer-design §1.1). Values are
  in the same order as the class's `INST` referents. There is no per-instance presence flag: an instance
  with no attributes contributes a **zero-length** String value.
- Each value on the wire is the binary.md String encoding: `u32` byte length (little-endian, our
  `siStrBytes`, `loader.lua:8081`) followed by the blob bytes. The existing `"01"` column streamer
  (`loader.lua:10030–10042`) already does exactly this, streaming per value — B1 needs no new framing.
- **No SSTR dedup:** type `0x01`, not `0x1c`. Identical blobs repeat verbatim per instance.
- **No name interning:** the blob repeats each attribute name in full (§2). There is no dictionary.

### 1.1 Empty-attribute forms (both legal, B1 emits the first)

| Form | Outer String value | Blob bytes | Reader behaviour |
|---|---|---|---|
| **Studio / rbx-dom emitted** | length 0 | *(zero bytes)* | empty map (`read_option_u32` → None) |
| Alternative | length 4 | `00 00 00 00` (inner count 0) | empty map |

rbx_types' writer emits zero bytes for an empty map (`writer.rs:19–21`); the binary serializer then
writes the zero-length String. **Exception:** the sibling property `StyleRule.PropertiesSerialize`
(same blob type, serial name `PropertiesSerialize`) MUST write the 4-byte count-0 form when empty —
Roblox requires its length field (`serializer/state.rs:1022–1029`, `rbx_xml/.../attributes.rs:23–28`).
B1's scope is `Instance.AttributesSerialize` only; if the encoder is ever reused for
`PropertiesSerialize`, it needs an `emptyAsCount0` flag. Do not special-case `AttributesSerialize`.

### 1.2 Database facts B1 must respect

- Canonical name `Attributes`, serial name `AttributesSerialize`, alias direction per above.
- Tags Hidden + NotScriptable ⇒ Lua-visible read of either name is **not** a capture path. Public
  capture is `Instance:GetAttributes()` / `GetAttribute(name)` (the paths the loader already uses,
  `loader.lua:2671, 7084`). No `gethiddenproperty`, no executor global.
- `AttributesReplicate` is a different, non-serializing property — ignore it.

## 2. Blob format (inner, per instance)

All integers little-endian, two's complement; all floats IEEE-754 (contrast binary.md PROP types:
**no** byte interleaving, **no** transformed integers, **no** Roblox float trick in here).

```
blob    := u32le(count) entry*          -- count = number of entries that follow
entry   := string(name) u8(innerType) value(innerType)
string  := u32le(byteLength) byte*
```

- **No version byte/field.** `attributes.md:3`: "there is no field for Version… future changes will be
  additions… or a new format entirely"; rbxattr calls this "Version 0" with no reserved bytes. The
  first 4 bytes are the entry **count**, not a version. B1 writes no version prefix.
- **Order:** rbx_types stores attributes in a `BTreeMap<String, Variant>` ⇒ ascending byte-lexicographic
  by name, and `write_attributes` iterates the map. Readers build a map, so any order parses; duplicate
  names collapse (map insert). **B1 MUST emit sorted-by-name** for determinism (task requirement;
  `pairs()` order from `GetAttributes()` is unspecified).
- **Name constraints (informational, do not enforce as a filter):** rbxattr says ≤100 bytes,
  `^[0-9A-Za-z_]*$`, not starting `RBX`; `rbx_dom_lua/customProperties.lua` allows `%w . - _ /` and
  `RBX` prefix is "reserved". The sources disagree; names returned by the engine already passed engine
  validation, so the encoder MUST NOT drop a name for charset reasons (only non-string/empty names,
  which cannot occur from `GetAttributes()`, are skipped as `invalidName`).

## 3. Inner value types (complete list)

Inner IDs are a **separate numbering** from binary.md PROP IDs (String is `0x02` here vs `0x01` there).
From `attributes.md` + `rbx_types/.../type_id.rs` (executable cross-check; `???` = reserved/unknown):

| ID | Type | Payload (all LE) | Reachable from Luau `GetAttributes()`? |
|---|---|---|---|
| `0x02` | String | `string` (u32le len + bytes) | ✅ `typeof == "string"` |
| `0x03` | Bool | 1 byte (`00`/`01`; readers treat ≠0 as true) | ✅ boolean |
| `0x04` | Int32 | `i32le` | ⚠️ decoder-only — Lua `number` is always f64; **never emit** |
| `0x05` | Float32 | `f32le` IEEE | ⚠️ decoder-only ("accepted… almost never generated", attributes.md) — **never emit** |
| `0x06` | Float64 | `f64le` IEEE | ✅ **every** Lua number (incl. integers, ±Inf, NaN) |
| `0x09` | UDim | `f32le Scale, i32le Offset` | ✅ UDim |
| `0x0A` | UDim2 | `UDim X` then `UDim Y` (X.Scale, X.Offset, Y.Scale, Y.Offset) | ✅ UDim2 |
| `0x0E` | BrickColor | `u32le Number` | ✅ BrickColor (`.Number`) |
| `0x0F` | Color3 | `3×f32le` R,G,B (0.0–1.0 components) | ✅ Color3 |
| `0x10` | Vector2 | `2×f32le` X,Y | ✅ Vector2 |
| `0x11` | Vector3 | `3×f32le` X,Y,Z | ✅ Vector3 |
| `0x14` | CFrame | `Vector3 Position, u8 rotationId, [9×f32le row-major R00..R22 iff id==00]` | ✅ CFrame |
| `0x15` | EnumItem | `string enumTypeName, u32le value` | ✅ EnumItem (needs `EnumType.Name`) |
| `0x17` | NumberSequence | `u32le count`, per keypoint `f32le Envelope, f32le Time, f32le Value` ⚠️ order differs from binary.md PROP 0x15 (Time,Value,Envelope) | ✅ NumberSequence |
| `0x19` | ColorSequence | `u32le count`, per keypoint `f32le Envelope(=0 on write), f32le Time, Color3` | ✅ ColorSequence |
| `0x1B` | NumberRange | `f32le Min, f32le Max` | ✅ NumberRange |
| `0x1C` | Rect | `f32le Min.X, Min.Y, Max.X, Max.Y` | ✅ Rect |
| `0x21` | Font | `u16le Weight, u8 Style, string Family, string CachedFaceId` | ✅ Font (CachedFaceId not Lua-visible ⇒ `""`) |

Unknown/reserved inner IDs in `type_id.rs`: `0x01, 0x07, 0x08, 0x0B–0x0D, 0x12, 0x13, 0x16, 0x18,
0x1A, 0x1D, 0x1E–0x20, 0x22+` — no spec, no emitter. B1 never writes them.

### 3.1 Explicitly unsupported — skip + count, never encode, never abort

These have **no inner type ID** (writer returns `UnsupportedVariantType`, `writer.rs:28–29`). The
task's "nested Content/UniqueId exclusions" land here: a `Content`- or `UniqueId`-typed attribute
value must **not** be routed into the binary.md PROP encoders for `0x22`/`0x1F` (those need SSTR /
referent / file-global state that does not exist inside a per-instance blob):

- **`int64`** — no inner Int64 exists in either spec. Do **not** lossily cast to Float64 (>2⁵³
  precision loss is silent corruption) and do not truncate to Int32. Count `unsupported.int64`.
  (Whether the engine even accepts `SetAttribute(name, int64)` is a B3 live question — §7.)
- `Content`, `UniqueId`, `DateTime`, `Instance` (Ref), `buffer`, `table`, `function`, `nil`
  (absent — `GetAttributes()` never yields it), and any other userdata (`Ray`, `Faces`, `Axes`,
  `Vector3int16`, `PhysicalProperties`, `SecurityCapabilities`, `AssetContentMap`, SharedString,
  Bytecode — all PROP-only types with no attribute ID).
- `EnumItem` whose enum-type name cannot be read (see §4) → count `unsupported.EnumItem`, skip entry.
- `Font` whose `Family` is not a readable string → count `unsupported.Font`, skip entry.

### 3.2 CFrame detail

Rotation-ID table (24 axis-aligned cases, IDs `02,03,05,…,23`) is identical to binary.md §CFrame.
**B1 v1: always emit ID `0x00` + full 3×3 matrix** (mirrors serializer-design §2.3's CFrame decision
and the existing PROP encoder's always-`0x00` behaviour, `loader.lua:8415`). Matrix byte order is
row-major `R00 R01 R02 R10 … R22` = `siCFrameComponents(v)[4..12]` (`loader.lua:8184`) — verified: the
spec's 45°-about-Y example reproduces byte-exact under row-major (§6, vector C45). The axis-aligned
short form is a size optimisation only; defer.

## 4. Loader capture design (B1 contract)

### 4.1 Gate (once per export, public API only)

- Probe on the root instance, once: `pcall(function() return typeof(inst.GetAttributes) == "function" end)`
  — a `typeof` presence check only (repo probe rule: presence tier never calls the API to "test" it
  beyond this lookup). Cache as `ctx.attrApi`. Also require `siBuffer ~= nil` for f32/f64 LE encoding
  (the serializer already depends on buffer helpers; if absent, treat encoder as unavailable below).
- If `ctx.attrApi == false`: every instance's column value is `""`, and
  `skipped.attributesDetail.readFailed += 1` **per instance** (not per export — loss must be visible
  in the report; serializer-design: "silent loss is forbidden").
- Never: `inst.AttributesSerialize` / `inst.Attributes` reads, `gethiddenproperty`, any executor global.

### 4.2 Per-instance encode (`siEncodeAttributes(inst, ctx) -> blob:string`)

Called from `readColumnValue` (binary column pass and XML pass share it). Belt-and-braces: the caller
also wraps the whole call in `pcall`; catastrophic failure ⇒ `""` + `readFailed` — one bad instance
must never abort a ~156k export.

1. `ok, dict = pcall(inst.GetAttributes)` — fail or non-table ⇒ return `""`, count `readFailed`.
2. **Zero-attribute fast path:** `if next(dict) == nil then return "" end` — no keys table, no parts
   table, no count prefix. (The dict itself is engine-allocated; nothing else is.)
3. Collect keys, `table.sort(keys)` (Luau string `<` = bytewise, matches `BTreeMap` order).
4. Encode entries in sorted order into a `parts` list; **count prefix is written from the success
   count**, so skipped entries never corrupt the count: `blob = siU32LE(nOk) .. table.concat(parts)`;
   if `nOk == 0`, return `""` (the §1.1 emitted empty form — *not* count-0).
5. Each entry is encoded inside its own `pcall` (`encodeAttrEntry(name, value)`): returns
   `entryString` or `nil, reason`. `nil` ⇒ skip that attribute, bump the reason counter, continue.

### 4.3 Per-value dispatch (`typeof(v)`)

Strict component reads: use a strict `num(x)` (returns `x` iff `type(x)=="number"`, else `nil` ⇒ skip
entry) — **not** `siNum`, which silently substitutes 0 and would corrupt values. All component reads
via the existing `pcall`-safe `siComp` pattern, then strict-validate.

| `typeof` | ID | Components (strict) |
|---|---|---|
| `string` | 02 | raw bytes as-is (binary-safe; embedded NULs legal) |
| `boolean` | 03 | `01`/`00` |
| `number` | 06 | `siF64LE(v)` under pcall; NaN/±Inf pass through (writer/reader handle; rbx_types test keeps Infinity) |
| `UDim` | 09 | Scale (num→f32), Offset (num→i32 floor) |
| `UDim2` | 0A | X.Scale, X.Offset, Y.Scale, Y.Offset |
| `BrickColor` | 0E | `.Number` (num→u32 floor) |
| `Color3` | 0F | R,G,B (num→f32) |
| `Vector2` | 10 | X,Y |
| `Vector3` | 11 | X,Y,Z |
| `CFrame` | 14 | `siCFrameComponents(v)`: pos 1–3 f32, byte `00`, comps 4–12 f32 |
| `EnumItem` | 15 | enum type name via `pcall(v.EnumType.Name)` + `.Value`; any failure ⇒ skip (`unsupported.EnumItem`) |
| `NumberSequence` | 17 | `.Keypoints` array; per kp Envelope, Time, Value (strict nums) |
| `ColorSequence` | 19 | `.Keypoints`; per kp Time, Value(Color3); Envelope written `0.0` (writer.rs:40) |
| `NumberRange` | 1B | Min, Max |
| `Rect` | 1C | Min.X, Min.Y, Max.X, Max.Y |
| `Font` | 21 | Weight (`EnumItem.Value` or num), Style (same), Family (must be string else skip), CachedFaceId `""` |
| anything else | — | skip, counter `unsupported.<sanitized typeof>` (`[A-Za-z0-9_]{1,32}`) |

Float S32 helpers `siF32LE/siF64LE` currently return zero bytes on buffer failure
(`loader.lua:8042–8062`) — the §4.1 buffer gate covers export level; the per-entry `pcall` covers the rest.

### 4.4 Caps (B1-proposed defaults — coordinator may tune; every cap reports)

Within existing global caps (`maxBytes` via the sink, `timeBudgetMs`, slice yields every 256 instances
at `loader.lua:10014` — the encoder is bounded per instance so no mid-blob yield is needed):

| Cap | Default | On exceed |
|---|---|---|
| Encoded attributes per instance | 512 (sorted prefix — deterministic) | skip rest, `capped.count += dropped` |
| Single string-ish value (attr string, Font family, EnumItem name) | 1 MiB | skip entry, `capped.stringBytes += 1` |
| Sequence keypoints per attribute | 4096 | skip entry, `capped.keypoints += 1` |
| (name length) | none enforced (§2) | — |

### 4.5 Counters (extend `ctx.skipped`; surface in result per B2)

```
skipped.attributes                       -- instances with ANY attribute loss (compat with serializer-design §2.3 meaning)
skipped.attributesDetail.readFailed      -- GetAttributes failed / API absent
skipped.attributesDetail.unsupported     -- { int64=N, Content=N, UniqueId=N, DateTime=N, EnumItem=N, Font=N, <typeof>=N }
skipped.attributesDetail.invalidName     -- non-string/empty name (defensive; unreachable from engine)
skipped.attributesDetail.capped          -- { count=N, stringBytes=N, keypoints=N }
attrsEncoded                             -- total attributes successfully written (new top-level counter)
```

An instance whose attributes **all** encode cleanly does not touch `skipped.attributes`. The old
enumeration-time increment (any non-empty dict, `loader.lua:9776`) is deleted with the call — B1 must
note the semantics change: `skipped.attributes` now means "instances with attribute loss", which is
what serializer-design §2.3 already defines it as ("counts instances whose attributes were not
serialized"). **Root instances included:** the old code never counted the model root (record seeded
before the loop, `loader.lua:9733`); the column pass covers every record including roots — a fidelity fix.

### 4.6 Determinism

Sorted names + Float64 numbers + always-`00` CFrame + Envelope-0 ColorSequences ⇒ byte-identical
blobs across runs over the same tree. (Live-tree mutation mid-export is tolerated per §5.3 of the
frozen design; vanishing instances resolve through existing `pcall` paths.)

## 5. B1 integration checklist (exact touch points, no other files)

1. `siMergedProps` (`loader.lua:9195`): after the Source guarantee, append
   `{"AttributesSerialize","01"}` if serial absent — in **both** the known-class branch and the
   unknown-class fallback (`loader.lua:9201`, which currently yields only Name+archivable; unknown
   classes are still Instances and can carry attributes). PROP-chunk order changes ⇒ B1 updates
   loader-static test pins deliberately (same pattern as §7 of serializer-design).
2. `readColumnValue` (`loader.lua:9810`): before `siReadPropValue`, add the Source-style special case:
   binary → `return siEncodeAttributes(inst, ctx), true, "01"`; XML → `return blob, true, "1d"`.
   (Returning a wasValid 4th value is unnecessary — mirror Source's 3-value return.)
3. New `siEncodeAttributes` + `encodeAttrEntry` helpers beside the other `si*` encoders (after
   `siCFrameComponents`, ~`loader.lua:8206`); reuse `siStrBytes, siU32LE, siF32LE, siF64LE, siComp,
   siCFrameComponents, siEnumNumber`.
4. Delete enumeration counting block `loader.lua:9772–9777`.
5. **Do not hand-edit the generated `SI_DB` block.** `scripts/gen-saveinstance-db.mjs` referenced in
   its header (`loader.lua:8658`) is **absent from the tree** (verified: `scripts/` has no such file)
   — merge-layer injection (step 1) is the only correct v1 route. Generator fix is a Wish (§8).
6. XML empty-blob: `<BinaryString name="AttributesSerialize"></BinaryString>` — matches rbx-dom XML.
7. No wire-protocol bump, no new tool, no `TOOL_REQUIREMENTS` change (capture is public Instance API,
   not an executor global — nothing to gate in `src/probe/requirements.ts`).

## 6. Hex test vectors (for B1)

Computed with an independent local encoder from §2/§3 and cross-checked against the spec's own worked
examples — UDim `{123,456}`, UDim2 `{1,2,3,4}`, CFrame identity, and the 45° CFrame matrix all
reproduce `attributes.md` byte-exact. `blob` = inner AttributesSerialize value;
`propval` = what the `"01"` column streamer emits on the wire (`u32le(len) ++ blob`, = `siStrBytes(blob)`).
Spaces are visual only.

| Case | blob (hex) | propval (hex) |
|---|---|---|
| **empty** (no attributes) | *(zero bytes)* | `00 00 00 00` |
| empty, alt count-0 form (decoder must accept; B1 does not emit) | `00 00 00 00` | `04 00 00 00 00 00 00 00` |
| Bool `Flag=true` | `01 00 00 00 04 00 00 00 46 6c 61 67 03 01` | `0e 00 00 00` ++ blob |
| String `Greeting="Hello"` | `01 00 00 00 08 00 00 00 47 72 65 65 74 69 6e 67 02 05 00 00 00 48 65 6c 6c 6f` | `1a 00 00 00` ++ blob |
| Float64 `Number=1.5` | `01 00 00 00 06 00 00 00 4e 75 6d 62 65 72 06 00 00 00 00 00 00 f8 3f` | `17 00 00 00` ++ blob |
| Color3 `Tint=RGB(0,102,255)` | `01 00 00 00 04 00 00 00 54 69 6e 74 0f 00 00 00 00 cd cc cc 3e 00 00 80 3f` | `19 00 00 00` ++ blob |
| UDim `Size=UDim(123,456)` | `01 00 00 00 04 00 00 00 53 69 7a 65 09 00 00 f6 42 c8 01 00 00` | `15 00 00 00` ++ blob |
| UDim2 `Pos=UDim2(1,2,3,4)` | `01 00 00 00 03 00 00 00 50 6f 73 0a 00 00 80 3f 02 00 00 00 00 00 40 40 04 00 00 00` | `1c 00 00 00` ++ blob |
| Rect `Bounds=Rect(10,20,30,40)` | `01 00 00 00 06 00 00 00 42 6f 75 6e 64 73 1c 00 00 20 41 00 00 a0 41 00 00 f0 41 00 00 20 42` | `1f 00 00 00` ++ blob |
| Vector3 `Offset=(10,20,30)` | `01 00 00 00 06 00 00 00 4f 66 66 73 65 74 11 00 00 20 41 00 00 a0 41 00 00 f0 41` | `1b 00 00 00` ++ blob |
| Vector2 `Delta=(10,20)` | `01 00 00 00 05 00 00 00 44 65 6c 74 61 10 00 00 20 41 00 00 a0 41` | `16 00 00 00` ++ blob |
| BrickColor `Shade=1004` | `01 00 00 00 05 00 00 00 53 68 61 64 65 0e ec 03 00 00` | `12 00 00 00` ++ blob |
| NumberRange `Range=(10,20)` | `01 00 00 00 05 00 00 00 52 61 6e 67 65 1b 00 00 20 41 00 00 a0 41` | `16 00 00 00` ++ blob |
| EnumItem `Mat=Material/2` | `01 00 00 00 03 00 00 00 4d 61 74 15 08 00 00 00 4d 61 74 65 72 69 61 6c 02 00 00 00` | `1c 00 00 00` ++ blob |
| CFrame `Transform=CFrame(1,2,3)` (axis-aligned id `02`, spec form) | `01 00 00 00 09 00 00 00 54 72 61 6e 73 66 6f 72 6d 14 00 00 80 3f 00 00 00 40 00 00 40 40 02` | `1f 00 00 00` ++ blob |
| CFrame `Transform=CFrame(1,2,3)` (**B1 v1 emitted form**: id `00` + identity matrix) | `01 00 00 00 09 00 00 00 54 72 61 6e 73 66 6f 72 6d 14 00 00 80 3f 00 00 00 40 00 00 40 40 00 00 00 80 3f 00 00 00 00 00 00 00 00 00 00 00 00 00 00 80 3f 00 00 00 00 00 00 00 00 00 00 00 00 00 00 80 3f` | `43 00 00 00` ++ blob |
| CFrame `CFrame(1,2,3)*Angles(0,45°,0)` (decoder/full-matrix check; = spec example) | `01 00 00 00 09 00 00 00 54 72 61 6e 73 66 6f 72 6d 14 00 00 80 3f 00 00 00 40 00 00 40 40 00 f3 04 35 3f 00 00 00 00 f3 04 35 3f 00 00 00 00 00 00 80 3f 00 00 00 00 f3 04 35 bf 00 00 00 00 f3 04 35 3f` | `43 00 00 00` ++ blob |
| NumberSequence `Seq` kps (env,time,val) `(0,0,0)(0,.5,1)(.5,1,1)` | `01 00 00 00 03 00 00 00 53 65 71 17 03 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 3f 00 00 80 3f 00 00 00 3f 00 00 80 3f 00 00 80 3f` | `34 00 00 00` ++ blob |
| ColorSequence `CSeq` 1kp `(0, red)` | `01 00 00 00 04 00 00 00 43 53 65 71 19 01 00 00 00 00 00 00 00 00 00 00 00 00 00 80 3f 00 00 00 00` | `21 00 00 00` ++ blob |
| Font `F` weight 400 style 0 | `01 00 00 00 01 00 00 00 46 21 90 01 00 2c 00 00 00 72 62 78 61 73 73 65 74 3a 2f 2f 66 6f 6e 74 73 2f 66 61 6d 69 6c 69 65 73 2f 53 6f 75 72 63 65 53 61 6e 73 50 72 6f 2e 6a 73 6f 6e 33 00 00 00 72 62 78 61 73 73 65 74 3a 2f 2f 66 6f 6e 74 73 2f 66 61 6d 69 6c 69 65 73 2f 53 6f 75 72 63 65 53 61 6e 73 50 72 6f 2d 52 65 67 75 6c 61 72 2e 74 74 66` | `74 00 00 00` ++ blob |
| **Multi** sorted: `Alpha=1.5` (06), `Zebra=true` (03) — inserted Zebra-first, must emit Alpha first | `02 00 00 00 05 00 00 00 41 6c 70 68 61 06 00 00 00 00 00 00 f8 3f 05 00 00 00 5a 65 62 72 61 03 01` | `21 00 00 00` ++ blob |
| Int32 decoder-only `N=-7` (B1 never emits; reader vector) | `01 00 00 00 01 00 00 00 4e 04 f9 ff ff ff` | `0e 00 00 00` ++ blob |
| Float32 decoder-only `N=1.5` (B1 never emits; reader vector) | `01 00 00 00 01 00 00 00 4e 05 00 00 c0 3f` | `0e 00 00 00` ++ blob |

Negative vectors B1 must assert (encoder-level, live or unit): `int64` value ⇒ entry absent +
`unsupported.int64=1`; `Content`/`UniqueId`/`DateTime` attribute ⇒ entry absent + counted; a dict with
one good + one bad attribute ⇒ blob contains only the good entry with count prefix 1.

Independent cross-check available to B1/B3: decode the exported file with MIT `rbx_binary` and assert
the `Attributes` map equals the source `GetAttributes()` (modulo skipped counters); plus the
serializer-design F-series Studio-open fixture with one attribute of each §3 type.

## 7. XML readable form — note (zero-cost form adopted; human-readable form rejected)

MIT XML (`rbx_xml/src/types/attributes.rs`) does **not** explode attributes into readable elements:
it writes the identical blob as `<BinaryString name="AttributesSerialize">base64</BinaryString>`
(empty ⇒ empty element text; `PropertiesSerialize` only gets the count-0 blob). A human-readable
`<Attributes>`-per-value XML form would be nonstandard and Studio already parses the BinaryString
form. B1 gets the correct XML form for free via the existing `"1d"` branch (§5 step 2) — that is the
zero-cost path. serializer-design §2.3's "XML SHOULD emit readable `<Attributes>`" should be amended
by the coordinator to match this evidence.

## 8. Risks / open gates for B1+B3

1. **Studio acceptance of always-`00` CFrame in attributes** — spec- and reader-legal; Studio gate
   (F-fixture with a rotated-CFrame attribute) must confirm before claiming fidelity.
2. **`EnumItem.EnumType`** availability in the executor client — pcall-guarded skip is safe, but B3
   should confirm the property exists live; if not, EnumItem attributes will always count as skipped.
3. **`int64`/`Content` attributes may be uncreatable via `SetAttribute`** (Creator Docs value list
   matches §3 exactly) — B3 probe: attempt `SetAttribute` with int64/Content/UniqueId/DateTime and
   record engine acceptance + round-trip `typeof`. Counters exist either way.
4. **`Font.Family` type** — assumed string; strict-validate (§4.3) so a Content userdata yields a
   counted skip, not corrupt bytes.
5. Nothing here was live-verified (docs-only subtask by design). Node tests can only pin statics;
   the blob vectors in §6 are the contract B3 must reproduce live.

## Bugs found

- **`binary.md` @9b2a1d2 has no AttributesSerialize spec at all** (no chunk, no type section; type
  table skips `0x21`). The normative doc is `docs/attributes.md` + `docs/binary-strings.md`, neither
  listed in serializer-design §8.2's reuse table — §8 should be amended to name them.
- **`attributes.md` typos:** UDim2 table's second row is labelled "X Offset" for the Y.Scale row
  (payload example is unambiguous); all three Vector3 rows say "Vector2". rbxattr spec is a stale
  subset (no Int32/CFrame/EnumItem/Font).
- **Loader wastes an alloc per instance:** enumeration calls `GetAttributes()` on every child
  (`loader.lua:9772`) purely to count `skipped.attributes` — at 156k instances that is 156k dicts
  thrown away — and it **misses the model root** entirely (seeded at `loader.lua:9733`, never counted).
- **Generated DB excludes AttributesSerialize** (`loader.lua:8858`) **and the generator it credits,
  `scripts/gen-saveinstance-db.mjs`, does not exist in the tree** — regeneration as §2.1 of the frozen
  design describes is currently impossible; merge-layer injection (§5) is the workaround.
- **`siF32LE`/`siF64LE` silently return zero bytes** when `buffer` is missing (`loader.lua:8042`) —
  reused blindly they would manufacture corrupt attribute values instead of counting a skip (§4.3 gate).
- **serializer-design §2.3 assumed a readable XML `<Attributes>` form**; MIT XML reality is the
  BinaryString+base64 blob (§7). Design text needs the coordinator amendment.
- **Spawn-prompt cell-ID garble** (survey cell vs A2 cell): resolved programmatically via
  `hive_cells` on epic `…mxvqij24r3f` → A2 = `…mxvqij3fz37`; no wrong-cell completion was issued.

## Did not work well

- Starting from `binary.md` alone dead-ends: the Attributes spec lives in a sibling doc
  (`attributes.md`) that neither the task prompt nor serializer-design §8 names. Had to clone the
  pinned rbx-dom tree to `/tmp` and grep — fast once found, but the omission cost the exploration.
- `hivemind_find` returned zero results for this topic (no prior learnings on AttributesSerialize).
- One PowerShell probe failed on a non-existent `Out-Object` cmdlet (own error, retried cleanly);
  no impact on findings.

## Wishes

- rbx-dom: document type `0x21` (SecurityCapabilities) and the AttributesSerialize PROP in
  `binary.md`, fixing the internal-ID gaps and the UDim2/Vector3 table typos in `attributes.md`.
- **Check in `scripts/gen-saveinstance-db.mjs`** and regenerate `SI_DB` with AttributesSerialize
  included properly, retiring the merge-layer injection (step 1) once the generator lands.
- A Studio-side fixture verdict on: int64/Content attribute creation, always-`00` CFrame
  acceptance, and `EnumItem.EnumType` presence — one small place file settles all three for B3.
- Coordinator amendment of serializer-design §2.3/§8 (attributes promoted from Tier-2-deferred;
  `attributes.md`/`binary-strings.md` added to the MIT reuse table; XML form corrected to BinaryString).
