# GitHub `saveinstance` + Roblox serializer survey

- **Cell:** `roblox-mcp-8bybl8-mxvmubhdzka` · **Epic:** `roblox-mcp-8bybl8-mxvmubgi2fc` · **Coordinator:** RedMountain
- **Researcher:** GoldHawk · **Date of all observations:** **2026-12-20** (GitHub API + `raw.githubusercontent.com`, unauthenticated)
- **Branch context:** `swarm/blade-ball-research` (this file is untracked research; no tracked files touched)
- **Companion doc:** `docs/research/saveinstance/current-state-audit.md` (what our `saveinstance_export` / `saveinstance_retrieve` do today)
- **Goal it feeds:** a *clean-room, Studio-openable exporter* (binary `.rbxl/.rbxm` + XML), broad property/script coverage, streaming for ~156k-descendant places, progress, typed errors/caps.

> **Rule applied to this report:** no source code copied beyond tiny API/identifier names. Every claim about a repo is backed by a repo/commit/license URL in §9.

---

## 0. How this was gathered (search log, 2026-12-20)

GitHub REST search (`/search/repositories`, sort `stars`, desc) unless noted. `total` is GitHub's `total_count`.

| # | Query (`q=`) | `total` | Signal kept |
|---|---|---|---|
| 1 | `saveinstance` | 171 | ~15 Roblox-relevant of 40 fetched; rest were Android `SavedInstanceState` noise |
| 2 | `saveinstance syn` | 11 | USSI mirrors + `USSI-Redux` |
| 3 | `rbxmx` | 78 | `remodel`, `Roblox-File-Format`, `rbxmk`, `pyrxbm`, `rbxm2sl`, `rbxmx-to-ts` |
| 4 | `rbxm binary format writer` | 0 | — |
| 5 | `rbx-instance-serializer` | 2 | `Dekkonot/rbx-instance-serializer`, `darkceius/…` |
| 6 | `roblox map dumper` | 4 | `Arkxi-DumperGo`, `CopyWithSammy`, `bersihbersih` (anti-LOD/streaming dumper) |
| 7 | `uncopylock` | 174 | USSI + USI again; mostly asset archives (out of scope) |
| 8 | `roblox place file writer luau` | 0 | — |
| 9 | `decompile roblox script executor` | 0 | — |

Direct lookups (not search): `GET /repos/{owner}/{repo}`, `GET /repos/{owner}/{repo}/git/trees/HEAD?recursive=1`, `GET /repos/{owner}/{repo}/commits?per_page=1` (commit count from the `Link: rel="last"` page number; HEAD SHA + date from the first item), and `raw.githubusercontent.com/{owner}/{repo}/{branch}/{path}` for README/LICENSE/source. All fetched on 2026-12-20.

**Negative result worth recording:** `luau/UniversalSynSaveInstance` — the repo the USSI README tells you to use — returns **HTTP 404** on 2026-12-20 (`/repos/luau/UniversalSynSaveInstance` → `"Not Found"`). Likewise `stfulua/SaveInstance` (the "SynSaveInstance" that `TheAdministratorEdits/SaveInstance` points at) is 404.

**Caveats.** (a) Stars/commits are point-in-time. (b) I read the Luau implementations at headline + targeted-section depth (API calls, option tables, traversal, property filter, decompile path, buffer logic); I did not audit every data-type descriptor. (c) Licence verdicts are engineering triage by a non-lawyer: "CLEAN-ROOM-ONLY" means *read to understand, do not copy or translate*. (d) Repos whose README is a marketing banner (`SeorbSaveInstance`) were judged mostly on their licence file and claimed feature list.

---

## 1. Executive summary

1. **There is one real design lineage, and it is AGPL-3.0.** Every capable executor-side saveinstance in 2026 descends from *Synapse X's* 2019 `saveinstance` → *Moon/LorekeeperZinnia*'s original → **UniversalSynSaveInstance (USSI)**. USSI ships **AGPL-3.0 with a Section 7(b) attribution rider** (mandatory credit string, no authorship claim, must ship the licence). Four of the top implementations (`rbxlx/…`, `astralsc/…`, `USSI-Redux`, `BetterSaveinstance-Complete`, `CompleteSavePlace`) are AGPL-3.0. **We must clean-room the design ideas and not copy or paraphrase code from any of them.**
2. **The "54-star USSI repo" is not the full implementation.** `rbxlx/UniversalSynSaveInstance` (54★) has only **16 commits** and its root `saveinstance.luau` is a ~1 KB *loader* that `HttpGet`s the real script from the now-dead `luau/…` org. What that repo *does* carry is the readable annotated implementation (`Tools/saveinstance_indented.luau`, 66,257 B, 1,845 lines) plus a suite of Python/Luau **dumpers** that measure Roblox serialization behaviour. The **full-history implementation** (561 commits, 222,659-byte single file) lives in `astralsc/UniversalSynSaveInstance` (marked "RIP: Reupload").
3. **Binary `.rbxl`/`.rbxm` is a solved, permissively-licensed problem outside the executor world — and the executor world mostly hasn't done it.** rbx-dom's `docs/binary.md` (49,151 B, MIT) + `docs/xml.md` (31,379 B, MIT) + `rbx_dom_lua/src/database.json` + `patches/*.yml` give us a full, MIT-licensed spec + reflection database + per-class property patches. Several MIT implementations exist (C#, Go, Python, Rust, Lua). In the saveinstance family, USSI's annotated copy still marks `Binary` as unsupported; only `CompleteSavePlace` claims both binary and XML paths.
4. **Property coverage is a filtering problem, not an enumeration problem.** USSI fetches `MaximumADHD/Roblox-Client-Tracker`'s `Mini-API-Dump.json` **at runtime** and keeps only members where `Serialization.CanSave == true && Serialization.CanLoad == true`. That single rule resolves overlapping/obsolete properties (`Humanoid.Health` vs `Health_XML`; `BasePart.Color` vs `Color3` vs `Color3uint8`) without hand-maintained ignore lists. It then merges the executor's `getproperties` + `getspecialinfo` to reach NotScriptable/hidden properties, and patches one known alias (`BasePart.Color3uint8 → "Color"`). For us, the equivalent authoritative source is rbx-dom's generated `rbx_reflection_database` / `rbx_dom_lua/src/database.json` (MIT) rather than the unlicensed Client-Tracker dump.
5. **Script capture is the one capability no clean-room can synthesise.** It needs bytecode from the client (`getscriptbytecode`) and a Luau decompiler: either the executor's `decompile` (with per-script timeout + cache), or an **off-machine decompile API** (USSI's fallback POSTs `{version:5, bytecode:<b64>}` and RiseBlox uses `https://api.lua.expert/v1/decompile` at ~500 req/min, in-flight cap 30, 7-day disk cache). Sending game bytecode to a third-party service is a data-egress decision for us, not just an engineering one.
6. **"Streaming for large places" is genuinely unsolved in this ecosystem.** Only `g0shtj0sh/CompleteSavePlace` addresses `StreamingEnabled` (a "GPS" preset walks a bounded grid to collect streamed zones before export). Everyone else traverses the live client tree, which simply does not contain out-of-stream instances. Our 156k-descendant target is about *cooperative yielding + chunked buffers*, not streaming-enabled collection: USSI/BetterSaveinstance emit into a table buffer, flush at a `SaveCacheInterval`, and `task.wait()` inside the traversal loop.
7. **Licence-safe reuse set is small but sufficient:** rbx-dom (MIT), Roblox-File-Format (MIT, C#), rbxmk (MIT, Go), pyrxbm (MIT, Python), rbx-binary-format (MIT, Lua), remodel (MIT, Rust), `twepro823-beep/D.E-save` (MIT, independent Luau RBXLX writer). **AVOID:** `RiseBlox/UltimateSaveInstance` (no licence), `Dino-V/SaveInstance` (no licence), `RealBeemo/SaveInstance` (no licence), `rbxlx/SomeHub` (no licence), `MaximumADHD/Roblox-Client-Tracker` (no licence file), `Devraj2010isme/SaveinstanceScriptsArchive` ("none owned by me"), and `Son2k13bskb/SeorbSaveInstance` (declares MIT over AGPL-derived code — defective).

---

## 2. Deep dive — UniversalSynSaveInstance (USSI)

### 2.1 Repo topology: three mirrors, one codebase

| Repo | ★ | Commits | Last push | HEAD | What it actually is |
|---|---|---|---|---|---|
| `rbxlx/UniversalSynSaveInstance` | 54 | 16 | 2026-11-27 | `80f427d` | Topical fork of the USSI repo: **annotated single-file implementation** at `Tools/saveinstance_indented.luau` (66,257 B / 1,845 lines), plus `Tools/*` dumpers and `TODO/PropertyPatches.luau`. Root `saveinstance.lua` / `saveinstance.luau` are ~1 KB `HttpGet` loaders pointing at `luau/UniversalSynSaveInstance` (**404**) and a Codeberg backup (`codeberg.org/phoriah/UniversalSynSaveInstance`). |
| `astralsc/UniversalSynSaveInstance` | 7 | 561 | 2026-11-23 | `257ae29` | "(RIP: Reupload of UniversalSynSaveInstance)" — **full commit history + the real 222,659-byte `saveinstance.luau`** (`--!native`, `--!optimize 2`, `--!nonstrict`), copyright headers `UniversalSynSaveInstance https://discord.gg/wx4ThpAsmw`. Same README/licence as USSI. |
| `andrewexec/USSI-Redux` | 2 | 47 | 2026-12-02 | `e575f99` | Archive of `github@luau`'s project (links a Wayback snapshot of it), refresh cadence, own docs site. AGPL-3.0. |

USSI self-describes as "resurrecting the `saveinstance` function from Synapse X"; README credits **Moon/LorekeeperZinnia** (originator), **@Acrillis** and **@mblouka**, and the **Synapse X 2019** base. It is the common ancestor of every active fork below.

### 2.2 Binary format produced (USSI)

- **XML only in the distribution we can read.** Output names: `place<PlaceId>.rbxlx`, or `model<PlaceId>_<GetDebugId>.rbxmx` when saving an `Instance` (`Tools/saveinstance_indented.luau` L1033–L1035). The options block still carries `Binary = false` with the comment "no binary support yet" (L856) and `DisableCompression` (L867), so binary/compression are declared-but-unimplemented in this copy. `CompleteSavePlace` is the only family member whose README claims binary `.rbxl/.rbxm` paths.
- **Serialization mechanics we can observe without copying:** per-item `<Item class= referent=>` with `referent` = `"RBX"` + UUID-v4-shaped id (USSI comment L737); `<Properties>` block per item; strings emitted as CDATA when they contain newlines (L235), XML entity escapes tabulated over `& < > " '` plus ASCII control ranges (L52–L72); `SharedString` gets a synthetic monotonically-increasing Base64 key (starts at 1e15) rather than a real BLAKE2b/MD5 (L178–L190, with the author's own note that Roblox uses truncated BLAKE2b); `BinaryString` values go through Base64 (L1541–L1543) via the `Reselim/Base64` library `HttpGet`'d at runtime and wrapped around `buffer` (L105–L110); numeric special-casing in the descriptor table (`__APIPRECISION`, `__EXTREMIFY`, L194–L200+).
- **Write path:** a `savebuffer` table accumulates fragments; `table.concat` produces the chunk (L1307) which is committed with `writefile(placename, total)` (L1309); the buffer is flushed whenever `SaveCacheInterval` is exceeded (L1344) and the loop yields with `task.wait()` (L1117, L1314). A human-readable size log uses 0x400-powers units (L1288–L1299). Header is `--!native`.

### 2.3 Property coverage & API-dump filtering (the key idea)

- At runtime USSI downloads `https://raw.githubusercontent.com/MaximumADHD/Roblox-Client-Tracker/roblox/Mini-API-Dump.json` (L595–L597), `JSONDecode`s it (L632), and for each class/member keeps only properties where **`Serialization.CanSave and Serialization.CanLoad`** (L664). The author's rationale (L665–L667) is explicit: `CanSave` supersedes a `Deprecated` check and **eliminates hand-written ignore lists** — e.g. `Humanoid.Health` is `CanSave=false` while `Health_XML` is `CanSave=true`; for `BasePart`, only `Color3uint8` survives among `Color/Color3/Color3uint8`.
- Hidden/NotScriptable values come from executor APIs: `getproperties` and `getspecialinfo` are read and **merged into one table** (L528–L546); a small `NotScriptableFixes` table maps `BasePart.Color3uint8 → "Color"` (L574–L578). The author's TODO points at three prior-art property-notes files: `Dekkonot/rbx-instance-serializer/src/API.lua`, `MaximumADHD/Roblox-File-Format/Plugins/GenerateApiDump/PropertyPatches.lua`, and `rojo-rbx/rbx-dom/rbx_dom_lua/src/customProperties.lua` + `patches/` (`TODO/PropertyPatches.luau`).
- **The dumpers are the real asset of the 54★ repo.** `Tools/` holds Python + Luau probe scripts whose `Dump` outputs are committed data: `Interesting Properties Behavior/Dump` (23,464 B, flags like `{CanSave Only}`, `{CanLoad Only}`, `{Deprecated}`, `__api_dump_class_not_creatable__`), plus dumpers for DataType values, "doesn't inherit from class", "NotCreatable" expected classes, "fake NotCreatable", "NilInstance error", NotScriptable-related, Potentially Missing Properties, and an instance-serializer API dumper. `astralsc` has a superset (`Content DataType`, `Serialized Content Properties`, `Default Property Differs/Dump` at 71,887 B, `Interesting Properties Behavior/Dump` at 41,592 B). These are AGPL data files: read for method, don't vendor.

### 2.4 Script capture

- `noscripts=true` short-circuits to a placeholder comment (L1101–L1104).
- Native path: executor `decompile(Script, Timeout)` wrapped in a `task.spawn` + `task.wait(Timeout)` race via `coroutine.running()/yield/resume`, accepting a numeric timeout (L149–L176). Per-save cache in `getgenv().scriptcache` (L1000, L1096–L1122); failed decompiles become a `--[[ Failed to decompile … ]]` comment rather than aborting the save (L1123).
- Fallback path (when no `decompile` but `request` + `getscriptbytecode` exist): take `getscriptbytecode(Script)`, `Base64_Encode` it, POST `{ version = 5, bytecode = … }` as JSON to a remote decompiler and return `decoded.output` when `decoded.status == "ok"` (L120–L147). **Bytecode leaves the machine.** `BetterSaveinstance` and `RiseBlox` both keep this model, and RiseBlox documents the endpoint (`https://api.lua.expert/v1/decompile`), a 480 req/min budget (limit 500/min), `MaxInFlight=30`, and a 7-day disk cache.
- Blog/README notes: `Decompile` overrides `noscripts`, `DecompileTimeout` overrides `timeout`, `DecompileIgnore` exists; `mode="scripts"` collects only paths that lead to a script class (L1073–L1092, with a TODO noting sibling children are still saved).

### 2.5 Executor API surface assumed

USSI does **not** call globals directly. It loads **`UniversalMethodFinder`** from `rbxlx/SomeHub` (3,192 B — no licence file) which scans `getgenv()`, `shared`, `_G` for callables matching substring patterns and caches them in `getgenv().globalcontainer`. Patterns cover: `decompile`, `gethiddenproperty`, `sethiddenproperties`, `gethui`, `getnilinstances`, `getproperties`, `getspecialinfo`, `getscriptbytecode`, `protectgui`, `request`, `sethiddenproperty`, `writefile`. (The commented-out `readbinarystring` pattern is instructive: fuzzy matching is acknowledged to have false positives.)

Consumed helpers: `decompile`, `gethiddenproperty`, `sethiddenproperty`, `writefile`, `request`, `getscriptbytecode`, `getspecialinfo`/`getproperties`, `getnilinstances`, `gethui`, `protectgui`. Baseline Luau used: `bit32` (with a hand-rolled `byteswap` polyfill when missing, "Fluxus is missing byteswap"), `buffer`, `table.clone`, `table.freeze`, `loadstring`, `game:HttpGet`, `HttpService:JSONEncode/JSONDecode`, `settings()`/`UserSettings()` service fallbacks (L44+). `getgenv()` holds the cross-run cache.

**Design lesson for us:** USSI's capability model is *string-fuzzy discovery of whatever exists*, because executors rename everything. Our loader's `gate()` + probe scan is the stricter, auditable version of the same idea; the finder is a good fallback *pattern*, not code.

### 2.6 Options surface (parity checklist)

Options named across the USSI options block (L850–L890) and README TODO list: `mode` (`full` | `optimized` | `scripts` | anything else = custom), `noscripts`, `Decompile`, `DecompileIgnore`, `DecompileTimeout`, `timeout`, `ExtraInstances`, `FilePath`, `IgnoreDefaultProps`, `IgnorePropertiesOfNotScriptsOnScriptsMode`, `IsolateStarterPlayer`, `IsolatePlayerGui`/`IsolateLocalPlayer`, `IsolateLocalPlayerCharacter`, `NilInstances`, `Object` (→ `.rbxmx`), `RemovePlayerCharacters` (default true), `SavePlayers`, `ShowStatus` (Drawing not used — "can't reliably test"), `Callback`, `CopyToClipboard`/`Clipboard`, `Binary`, `DisableCompression`, `ScriptCache`, `SaveCacheInterval`.

`mode="optimized"` = fixed service whitelist (Chat, InsertService, JointsService, Lighting, MaterialService, Players, ReplicatedFirst, ReplicatedStorage, ServerScriptService, ServerStorage, SoundService, StarterGui, StarterPack, StarterPlayer, Teams, TextChatService, Workspace) and is rejected for model saves (L1046–L1072). `SavePlayers` is documented as producing Players that Studio won't show.

### 2.7 Streaming / performance approach

- Traversal is `GetChildren`/`GetDescendants` over the live client tree inside a coroutine; nothing asks the server for out-of-stream instances. For a `StreamingEnabled` place the saved file is only what the client currently holds.
- Cost control: table buffer + `table.concat` per chunk, `SaveCacheInterval` flush, periodic `task.wait()` yields, and an explicit README decision to keep `..`-concatenation out of hot paths (they note `table.concat` beat `string ..=` on huge concatenation counts).
- `BetterSaveinstance` adds: independent output chunks joined only if one string is required (peak-memory reduction), cooperative scheduling with inherited property tracking, referencing a reachability pass that moves dangling referents to a `Referenced Instances` folder or `null` instead of emitting broken referents.
- `CompleteSavePlace` adds: configurable "Lua work slices", JSON checkpoints, stage diagnostics, and the experimental **GPS streaming presets** that walk a bounded grid to collect streaming zones before an Ultra export — the README itself says coverage and Studio output remain **unverified**.

### 2.8 Maturity & limitations

- 54★ / 33 forks / 859 KB; 16 commits on the 54★ mirror, 561 on the full-history mirror; active Nov–Dec 2026; not archived.
- **Limitations (A):** XML only in the readable distribution; `writefile` holds one growing string + final concat (2× peak at write time); network required at runtime for API dump, Base64 encoder, and remote decompiler; property set tracks the *live* API dump so newly added classes can break saves; NotScriptable props depend on executor extras; no streaming-enabled collection; no progress channel to the host (only on-screen `ShowStatus`); remote decompile fallback egresses bytecode; AGPL-3.0 + §7(b) rider.

---

## 3. Comparator matrix — executor saveinstance family

`Format`: output serialization. `Props`: property filtering. `Scripts`: capture method. `APIs`: executor globals used. `Stream/Perf`: large-place strategy. `Lic`: SPDX from the repo's licence file (not the GitHub badge).

| Repo (★ · commits · last push) | Format | Props | Scripts | APIs assumed | Stream / perf | Maturity & standout | Key limitations | Lic |
|---|---|---|---|---|---|---|---|---|
| **rbxlx/UniversalSynSaveInstance** (54 · 16 · 2026-11-27 `80f427d`) | XML `.rbxlx`/`.rbxmx` only in distribution; `Binary`/`DisableCompression` declared but unimplemented (L856, L867) | Runtime `Mini-API-Dump.json` → keep `CanSave && CanLoad` (L664); merge `getproperties`+`getspecialinfo`; `Color3uint8→Color` patch; dumpers in `Tools/` | `decompile` w/ timeout+cache; else `getscriptbytecode` + remote JSON decompile (`version:5`); `noscripts` placeholder | fuzzy-found: decompile, gethidden/sethiddenproperty, writefile, request, getscriptbytecode, getproperties/getspecialinfo, getnilinstances, gethui, protectgui | `savebuffer` + `SaveCacheInterval` flush + `task.wait()` yields + size log; no StreamingEnabled handling | Best-documented reference; annotated 1,845-line file; dumper methodology | Root loader points at dead repo; XML only; runtime network deps; AGPL | AGPL-3.0 + §7(b) (GitHub: `NOASSERTION`) |
| **astralsc/UniversalSynSaveInstance** (7 · 561 · 2026-11-23 `257ae29`) | XML (full USSI 222,659 B file) | same lineage | same | same | same | **The real full-history implementation** for study; 63 `gethiddenproperty`, 27 `writefile`, 12 `decompile`, 11 `getscriptbytecode`, 6 `getnilinstances` refs | Same limitations; "RIP" reupload, low trust in maintenance | AGPL-3.0 + §7(b) |
| **andrewexec/USSI-Redux** (2 · 47 · 2026-12-02 `e575f99`) | XML | USSI lineage | USSI lineage | USSI lineage | active merges ("experimental" PR), own docs site, Wayback archive of original | Continuity mirror of `luau/…` | AGPL-3.0 |
| **ledutuu/BetterSaveinstance-Complete** (1 · 447 · 2026-10-08 `adb0805`) | XML (USSI fork; "Complete" build; also ships `save-full-volcano.luau` preset) | API metadata chain: Mini-API-Dump → versioned Full API/cache → Reflection fallback; filters hidden props equal to class defaults; skips empty `BinaryString`/`SharedString` | `getscriptbytecode` paths, Konstant 2.1 loaded locally, **custom decompiler plugin option**, `SaveBytecodeIfDecompilerFails`, `SaveCompilationErrors`, LinkedSource recovery via raw-content endpoint | local helper discovery (exact names first, depth ≤10, cycle-safe, yields); `gethiddenproperty` fixed to use `UGCValidationService:GetPropertyValue` | independent output chunks joined once; cooperative scheduling; one `<Item>` per instance; nil-instance roots filtered through `GetDescendants()`; `Referenced Instances` folder / `null` referents | Most feature-complete USSI fork; 447 commits; explicit "fixed gethiddenproperty (terrain)" | AGPL; adds dangerous options (`SafeMode` disconnects player, `KillAllScripts` hooks threads) | AGPL-3.0 |
| **g0shtj0sh/CompleteSavePlace** (1 · 22 · 2026-11-03 `1c66411`) | **binary `.rbxl/.rbxm` + XML `.rbxlx/.rbxmx`** paths | configurable roots/exclusions/properties/modes; environment adapters with fallbacks | Scripts preset w/ per-job timeouts; Map preset skips decompile/bytecode | adapter layer (detection + fallbacks), Potassium adapter | **configurable Lua work slices incl. large binary**; JSON checkpoints; stage diagnostics; **GPS streaming-zone grid collection** (experimental, unverified) | Only family member claiming binary + streaming-aware collection + checkpoints; "early development" | Self-declared unverified Studio output; 1★; AGPL | AGPL-3.0 |
| **Son2k13bskb/SeorbSaveInstance** (1 · 18 · 2026-06-04 `d4583d6`) | XML (USSI-based, single `seoSaveInstance.luau`) | USSI-style | claimed "100% map scanning", terrain voxel scan, union chunking, CSG −6 auto-fix | "Anti-kick levels 1–7" pacing | delays to avoid kick; mobile/web claims (unverified) | README is a marketing banner; 18 commits | Claims MIT over AGPL-derived code → **defective licence**; claims unverifiable | "MIT + USSI attribution" (4,197 B) |
| **RiseBlox/UltimateSaveInstance** (8 · 2 · 2026-11-28 `950a710`) | XML; table buffer | re-enables `gethiddenproperty` for union `MeshData2`/`ChildData2`; keeps SharedStrings; `UGCValidationService` hidden-prop fallback | **prepass** decompile through `api.lua.expert` v1 with RPM/in-flight/disk-cache options | `gethiddenproperty`, `decompile`, `request`, `UGCValidationService`; capability preflight report; debug log | table buffer vs O(n²) concat; progress bar + ETA | Terrain `SmoothGrid`+`PhysicsGrid`, decal/image/sound fidelity, union mesh fidelity | **No LICENCE file**; 2 commits; depends on third-party decompile API | none |
| **uken2525v3/Uken-SaveInstance** (1 · 17 · 2026-10-11 `b8f684a`) | XML `.rbxlx` ("Roblox XML Technical Education Project") | — | — | — | — | claims terrain + `UnionOperation` saving | LICENCE file = MIT (c) 2026 uken2525v3, README says "educational only / not for copy or publish" → **conflicting terms** | MIT file + README restriction |
| **twepro823-beep/D.E-save** (1 · 10 · 2026-06-10 `8e4a272`) | RBXLX-style XML string; `.rbxlx` via `writefile` | attributes + CollectionService tags encoded as best-effort binary properties; asset refs written as `Content` | `decompile` for Scripts | `writefile`, `request`/`http_request` (optional asset download), `gethiddenproperty` | optional asset fetching; small script | Clean, small, independent (not USSI-derived) | 10 commits; basic; asset download is opt-in egress | MIT (c) 2026 Methaw |
| **Dino-V/SaveInstance** (21 · 18 · 2016-10-09 `cc0c6eb`) | Elysian-era plain copy of Workspace, Lighting, ReplicatedFirst, ReplicatedStorage, StarterPack, StarterGui, StarterPlayer, Teams; LocalScripts + Terrain | hard-coded service list | none in README | Elysian-specific | none | Historical origin point (2016) | Pre-dates the XML DOM approach; **no licence** | none |
| **RealBeemo/SaveInstance** (1 · — · 2024-11-05 `88b5a39`) | — | — | Krampus + Lonegladiator's unluau decompiler | — | — | — | README: "KRAMPUS HAS BEEN DISCONTINUED, DOES NOT WORK ANYMORE"; **no licence** | none |
| **TheAdministratorEdits/SaveInstance** (1 · — · 2025-02-04 `33febf9`) | copy of SynSaveInstance | — | — | — | — | — | Points to `stfulua/SaveInstance` → **404**; provenance unclear | MIT |
| **HTDBarsi/saveinstanceV2** (1 · — · 2023-09-30 `8edbd92`) | no README, no licence | — | — | — | — | — | Uncharacterisable | none |
| **Devraj2010isme/SaveinstanceScriptsArchive** (4 · — · 2026-09-02) | archive of collected scripts | — | — | — | — | — | README: "none are owned by me" → redistribution | none |

Low-signal one-liners (0–1★, no README/licence, not individually assessed): `ARNOYTT/CopyWithSammy`, `Lunic123456/UltraSmartSaveInstance`, `BOXLEGENDARY/SaveInstance`, `Levv214/SaveinstanceLev`, `Matt-T-123/SaveInstance`, `fudoonus/saveinstance`, `TexasKaddin/saveinstance`, `xMelTuff/Free-Roblox-Maps-scripts-Dumper`, `iyorikm/bersihbersih` (described as "full map dumper v3 (anti-LOD/streaming)" — unlicensed, no code read).

---

## 4. Comparator matrix — serializers, specs & tooling (non-executor)

These are where the *format* knowledge lives, and they are almost all MIT.

| Project (★ · last commit) | Language | What it gives | Licence | Notes |
|---|---|---|---|---|
| **rojo-rbx/rbx-dom** (211 · 2026-12-16 `9b2a1d2`, created 2018) | Rust (+ Luau bindings) | `docs/binary.md` (**49,151 B**: header, `META`/`SSTR`/`INST`/`PROP`/`PRNT`/`END` chunks, every data type), `docs/xml.md` (**31,379 B**: format v4, type elements, SharedStrings, AssetContentMap), `rbx_binary` (serializer + deserializer + `chunk.rs` + `asset_content_map.rs` + round-trip tests against real `.rbxmx`/`.rbxl`), `rbx_xml`, `rbx_reflection_database` + `gen-reflection`, `rbx_dom_lua/src/database.json` (full property DB), `EncodedValue.lua`, `PropertyDescriptor.lua`, `customProperties.lua`, `allValues.json`, **`patches/*.yml` (~30 per-class patch files)** | **MIT** (c) 2018-2025 The Rojo Developers | The most authoritative public reference; actively maintained (commits within days of this survey). The `patches/` YAML is exactly the "Roblox doesn't behave like the dump says" layer USSI hand-built. |
| **MaximumADHD/Roblox-File-Format** (159 · 2026-12-18 `68f3f6e`, 2026-12-18 push) | C# | `RobloxFile` → `BinaryRobloxFile` / `XmlRobloxFile`; full DOM; `Plugins/GenerateApiDump/PropertyPatches.lua` (property-notes generator USSI's TODO cites) | **MIT** (c) 2019-Present MaximumADHD | README notes binary↔XML conversion is not directly supported. Best reference for "what the reader must accept". |
| **rojo-rbx/remodel** (178 · 2023-07-22) | Rust | Scriptable CLI multitool that reads/writes model & place files, interacts with Roblox.com | **MIT** (c) 2020 Lucien Greathouse | Reference for CLI-side property/asset handling; dormant since 2023. |
| **Anaminus/rbxmk** (139 · 2023-02-14 `8ea7575`) | Go | CLI + Lua-exposed API for rbx files (own reflection DB, binary+XML) | **MIT** (c) 2017 Anaminus | Author is an author of the Roblox format specifications; dormant since 2023. |
| **tapple/pyrxbm** (19 · 2024-01-10 `1c91143`) | Python | Create/manipulate `.rbxm`/`.rbxl` model/place files | **MIT** (c) 2022 Tapple Gao | Small, readable; useful for test-vector generation. |
| **Dekkonot/rbx-binary-format** (— · 2020-07-28 `9d2a092`) | Lua | `src/writer.lua` binary writer — cited by USSI README as the binary-format reference | **MIT** (c) 2020 Micah Reid | Youngest/smallest writer; 2020. |
| **Dekkonot/rbx-instance-serializer** (11 · 2022-04-25 `23f772f`) | Luau (Studio plugin) | Instances → Luau constructor code (not rbxlx); `src/API.lua` property-notes cited by USSI | **MIT** | Different target (code text, not file format); property knowledge is the reusable part. |
| **RobloxAPI/spec** (`rbxl.md` cited by USSI) | Docs | Community format specs | **CC-BY-SA 4.0** (20,135 B licence) | Share-alike: read-only reference; don't copy prose into deliverables. |
| **MaximumADHD/Roblox-Client-Tracker** (★ high, active) | Data + C# tooling | `Mini-API-Dump.json`, Full API dump, `PropertyPatches.lua`, "Roblox Client Tracker" bot pushing version pinning | **No LICENCE file found** | **Treat as factual reference only.** USSI/`BetterSaveinstance` fetch Mini-API-Dump at runtime. For us: prefer rbx-dom's MIT reflection database, or generate our own dump from the local Studio install's reflection metadata. |
| **rbxlx/SomeHub** (`UniversalMethodFinder.luau`, 3,192 B) | Luau | Fuzzy discovery of executor helpers by substring over `getgenv()`/`shared`/`_G`, caching into `getgenv().globalcontainer` | **No LICENCE file found** | Good *pattern*; don't copy. |

---

## 5. Decompiler & capability-discovery components (named, not surveyed in depth)

- **Executor `decompile(script[, timeout])`** — the only in-process capture; each executor's timeout-signature varies (USSI explicitly guards "second param being bool or string (deprecated)").
- **Remote decompile APIs** — USSI fallback: POST JSON `{version:5, bytecode:<base64>}` and read `{status:"ok", output}`. RiseBlox: `https://api.lua.expert/v1/decompile`, documented ~500 req/min, prepass with RPM 480 / in-flight 30 / 7-day disk cache. **Bytecode leaves the client machine.** `BetterSaveinstance` options `decompile` + `SaveBytecodeIfDecompilerFails` + `SaveCompilationErrors` show the alternative: keep bytecode locally when decompile is unavailable.
- **Konstant 2.1** — local Luau decompiler library bundled by `BetterSaveinstance` ("locally hosted version … for blazingly fast speed").
- **unluau** (Lonegladiator) — used by the defunct `RealBeemo/SaveInstance`; not independently assessed.
- **`getscriptbytecode`** — bytecode retrieval; the prerequisite for any decompile path.
- **`gethiddenproperty` / `sethiddenproperty` / `getproperties` / `getspecialinfo` / `getnilinstances`** — the executor extras that give hidden, NotScriptable, and orphaned instances. Later forks add `UGCValidationService:GetPropertyValue` as a fallback reader.
- **`getgenv().scriptcache`** — cross-invocation decompile cache convention used by USSI.

---

## 6. Licence table

Verdict key — **REUSE-OK permissive:** can use code/spec/data with attribution/notice. **CLEAN-ROOM-ONLY (copyleft-unknown):** read for behaviour only; no copying, translation, or close paraphrase. **AVOID:** unlicensed, or licence conflict/defect.

| Repository | SPDX / licence file | Copyright holder & terms | Verdict |
|---|---|---|---|
| `rbxlx/UniversalSynSaveInstance` | `AGPL-3.0-only` + §7(b) rider (GitHub API: `NOASSERTION`) | USSI contributors (phoriah et al.); licence text 35,535 B; README requires the credit string `UniversalSynSaveInstance …`, forbids claiming authorship, requires shipping the licence | **CLEAN-ROOM-ONLY** |
| `astralsc/UniversalSynSaveInstance` | `AGPL-3.0-only` + §7(b) (34,873 B) | same | **CLEAN-ROOM-ONLY** |
| `andrewexec/USSI-Redux` | `AGPL-3.0` (34,741 B) | same | **CLEAN-ROOM-ONLY** |
| `ledutuu/BetterSaveinstance-Complete` | `AGPL-3.0` (34,869 B) | USSI lineage | **CLEAN-ROOM-ONLY** |
| `g0shtj0sh/CompleteSavePlace` | `AGPL-3.0` (34,869 B) | — | **CLEAN-ROOM-ONLY** |
| `Son2k13bskb/SeorbSaveInstance` | "MIT + UniversalSynSaveInstance Attribution" (4,197 B) | claims MIT over USSI-derived code (AGPL requires derivatives stay AGPL) → **defective** | **AVOID** |
| `RiseBlox/UltimateSaveInstance` | none | — | **AVOID** |
| `Dino-V/SaveInstance` | none | — | **AVOID** |
| `RealBeemo/SaveInstance` | none | — | **AVOID** |
| `HTDBarsi/saveinstanceV2` | none | — | **AVOID** |
| `TheAdministratorEdits/SaveInstance` | MIT | copy of SynSaveInstance; upstream 404 | **CLEAN-ROOM-ONLY** |
| `uken2525v3/Uken-SaveInstance` | MIT file (c) 2026 uken2525v3 **vs** README "educational … not for copy or publish" | conflicting | **AVOID** |
| `twepro823-beep/D.E-save` | `MIT` (c) 2026 Methaw (1,063 B) | independent implementation | **REUSE-OK** |
| `Devraj2010isme/SaveinstanceScriptsArchive` | none ("none are owned by me") | redistributes others' code | **AVOID** |
| `rbxlx/SomeHub` (UniversalMethodFinder) | none | — | **AVOID** |
| `rojo-rbx/rbx-dom` | `MIT` (c) 2018-2025 The Rojo Developers (1,080 B) | spec docs + reflection DB + patches | **REUSE-OK** |
| `MaximumADHD/Roblox-File-Format` | `MIT` (c) 2019-Present MaximumADHD (1,076 B) | C# library + PropertyPatches generator | **REUSE-OK** |
| `rojo-rbx/remodel` | `MIT` (c) 2020 Lucien Greathouse (1,073 B) | — | **REUSE-OK** |
| `Anaminus/rbxmk` | `MIT` (c) 2017 Anaminus (1,065 B) | — | **REUSE-OK** |
| `tapple/pyrxbm` | `MIT` (c) 2022 Tapple Gao (1,067 B) | — | **REUSE-OK** |
| `Dekkonot/rbx-binary-format` | `MIT` (c) 2020 Micah Reid (1,066 B) | binary writer | **REUSE-OK** |
| `Dekkonot/rbx-instance-serializer` | `MIT` | property notes + Luau-code serializer | **REUSE-OK** |
| `RobloxAPI/spec` | `CC-BY-SA-4.0` (20,135 B) | — | **CLEAN-ROOM-ONLY** (share-alike prose) |
| `MaximumADHD/Roblox-Client-Tracker` | no licence file found | API dumps are data, but no grant | **AVOID** as vendored data; reference only |
| `luau/UniversalSynSaveInstance` | n/a — **404** | — | **AVOID** (dead pointer) |
| `stfulua/SaveInstance` | n/a — **404** | — | **AVOID** (dead pointer) |

---

## 7. Borrow vs clean-room, per feature (recommendation for our exporter)

We are building an **in-executor Luau exporter** (loader side) plus Node-side retrieval. "Borrow" = permissible today with MIT notice; "clean-room" = implement from the spec/behaviour, no code from AGPL repos.

| # | Feature | What the field does | Recommendation | Rationale |
|---|---|---|---|---|
| 1 | **XML writer (`.rbxlx`/`.rbxmx`)** | USSI emits hand-rolled item/properties XML with referents `RBX`+UUIDv4, CDATA for newline strings, entity-escape table, synthetic SharedString keys, Base64 BinaryString | **Clean-room, from docs** | `rojo-rbx/rbx-dom/docs/xml.md` (MIT, 31 KB) is the normative reference; we can follow its spec and cite it. Do **not** copy USSI's XML emitter or its descriptor table. Our existing code is already ours. |
| 2 | **Binary writer (`.rbxl`/`.rbxm`)** | Only `CompleteSavePlace` claims it (AGPL); USSI annotated copy says unsupported; the mature implementations are non-executor | **Borrow from MIT (with notice)** — rbx-dom `docs/binary.md`, `Dekkonot/rbx-binary-format` writer, `pyrxbm`/`Roblox-File-Format` for test-vector cross-checks | Binary is the hard part and the MIT ecosystem already solved it. Keep the implementation in Luau but port the *chunk layout* from the MIT spec and validate against files produced by `rbx_binary`/`Roblox-File-Format` test vectors. |
| 3 | **Property set / `CanSave && CanLoad` filtering** | USSI downloads `Mini-API-Dump.json` at runtime and keeps `CanSave && CanLoad`; merges executor `getproperties`/`getspecialinfo`; one alias patch | **Clean-room the rule; source the data from an MIT DB** | The *rule* ("only serialise what Roblox both saves and loads") is a fact about the format, not copyrightable expression; derive it from `rbx_dom_lua/src/database.json` + `patches/*.yml` (MIT) or from our own local reflection dump. Do **not** fetch the unlicensed Client-Tracker dump into shipped code paths. |
| 4 | **Property patches (overlaps, `Health_XML`, `Color3uint8`, NotCreatable, NotScriptable)** | USSI ships a `NotScriptableFixes` table + Python dumpers; rbx-dom ships `patches/*.yml`; Dekkonot's `API.lua` documents them | **Borrow rbx-dom `patches/*.yml` (MIT) as test expectations; implement patch table clean-room** | These are factual Roblox behaviours. Use the MIT YAML to build our own test fixtures; don't lift USSI's dumper outputs. |
| 5 | **Hidden / NotScriptable property access** | `gethiddenproperty`/`sethiddenproperty`/`getproperties`/`getspecialinfo`, with `UGCValidationService:GetPropertyValue` fallback (BetterSaveinstance, RiseBlox) | **Clean-room, via our probe registry** | Add these to `TOOL_REQUIREMENTS` + probes per AGENTS rules; no code reuse needed — the API names are facts. |
| 6 | **Script capture: decompile** | `decompile(script, timeout)` with coroutine race; cache in `getgenv().scriptcache`; failure → comment | **Clean-room** | Mechanism is generic (`task.spawn` + `task.wait` race is the obvious way). Cache key/behaviour is ours. |
| 7 | **Remote decompile fallback** | USSI: `getscriptbytecode` → Base64 → POST `{version:5, bytecode}`; RiseBlox: lua.expert with RPM/in-flight/cache | **Decision needed; default OFF** | This is data egress of game bytecode to a third party. If we ever add it, it must be explicit opt-in, documented, and probably proxied through the host (Node side) rather than the client. |
| 8 | **Bytecode preservation when decompile is absent** | `BetterSaveinstance` saves bytecode / `SaveBytecodeIfDecompilerFails`; USI `noscripts` placeholder | **Clean-room; adopt the idea** | Storing bytecode+compilation errors alongside (or instead of) missing source is a strict coverage win and needs no borrowed code. |
| 9 | **Large-place traversal & yielding** | `savebuffer` chunk table, `SaveCacheInterval` flush, `task.wait()` in traversal; BetterSaveinstance independent chunks joined once; CompleteSavePlace Lua work slices + JSON checkpoints | **Clean-room; adopt all three ideas** | Our ~156k-descendant target is exactly this. Timeline: slice by wall-clock budget, emit chunks to the host incrementally (our bridge has a job channel; a progress/stream channel is the gap the audit names). |
| 10 | **Streaming-enabled (`StreamingEnabled`) places** | Only CompleteSavePlace's experimental GPS grid collection; self-declared unverified | **Clean-room experiment, non-goal for v1** | Not solved by anyone. Treat as research spike; never claim coverage we haven't verified. |
| 11 | **Orphan/Nil instances** | `getnilinstances()`, filter through `GetDescendants()`, single `<Item>` per instance, `Referenced Instances` folder or `null` referents | **Clean-room** | Adopt the invariant (every reachable referent resolves) as a self-check in our writer. |
| 12 | **Player/character isolation, StarterPlayer isolation, service whitelist modes** | USSI options `IsolateLocalPlayer*`, `IsolateStarterPlayer`, `SavePlayers`, `RemovePlayerCharacters`, `mode=optimized` | **Clean-room; expose as options** | Behaviour-only parity; our option schema is our own (typed, validated host-side — unlike USSI's verbatim pass-through). |
| 13 | **File writing & destination** | `writefile(path, string)`; BetterSaveinstance avoids double-buffer; CompleteSavePlace uses adapters | **Clean-room; keep our existing retrieve path** | Per the audit, our retrieve path already scans known dirs with caps; the exporter should write to a known executor workspace dir and report the path + size. |
| 14 | **Executor capability discovery** | `UniversalMethodFinder` fuzzy substring scan (no licence) | **Do not borrow**; keep our probe-scan + `gate()` | Ours is stricter and auditable. Optionally add a *host-visible* diagnostic listing missing APIs (USI's "capability check" idea). |
| 15 | **Status/progress reporting** | `ShowStatus` (drawing, unreliable), RiseBlox progress bar + ETA, CompleteSavePlace JSON checkpoints | **Clean-room; wire to our host job channel** | Heavy places need resumable checkpoints (CompleteSavePlace's idea) surfaced as bridge progress instead of an on-screen overlay. |
| 16 | **Asset references / Content / decals / unions / terrain** | USI: `SmoothGrid`+`PhysicsGrid`, `MeshData2`/`ChildData2`; D.E-save: Content values + attributes + tags; Seorb: union chunking + CSG −6 fix | **Clean-room; take the *checklist* of data types from MIT docs; verify against our own captured places** | Terrain grids and union `MeshData2` are SharedStrings/hidden props — treat as "attempt, report, fall back to placeholder shape" (USI's bounding-box fallback idea). |

**Non-negotiables that come out of this survey**

1. **No AGPL text, identifiers-that-are-expressions, comments, or tables** may migrate from USSI/astralsc/BetterSaveinstance/CompleteSavePlace/USSI-Redux into our tree. Names of Roblox/executor APIs (`getscriptbytecode`, `gethiddenproperty`, `SmoothGrid`, …) are facts and may be used.
2. **Keep a provenance note** on every borrowed MIT piece (rbx-dom docs/DB/patches, and any of the MIT serializer repos) with its licence text and commit hash, so `AGPL-3.0` coverage never attaches to our code.
3. **Don't `HttpGet` `MaximumADHD/Roblox-Client-Tracker` JSON at runtime from shipped code** — no licence file exists there. Either generate our database locally or take rbx-dom's MIT reflection DB.
4. **The proxy `/writefile` single-string model is the main failure mode** the field keeps re-fixing (table buffer, chunked flush, one final concat, independent chunks). Our exporter should emit chunks, not one string.

---

## 8. Risks & open questions for the design

- **Spec drift:** every MIT reference except rbx-dom is cold (2020–2023). rbx-dom is the only one tracking current Roblox (`9b2a1d2`, 2026-12-16, 211★). Pin to it for the binary spec + database, and treat others as cross-checks.
- **Binary in-executor is unproven by the field.** The only vendor claiming it is AGPL and self-labels "early development / Studio output unverified". Our binary writer will have to be verified against Studio round-trips, not against a reference implementation's reputation.
- **Property coverage is a moving target** (Roblox ships weekly). The `CanSave && CanLoad` rule plus a *versioned* reflection DB keyed by client version is the robust shape; a hard-coded property list will rot. `BetterSaveinstance`'s fallback chain (Mini → Full API → Reflection) is the right idea to re-derive.
- **Decompile egress** must be a host-level, user-visible decision.
- **Unverified claims in this survey** I could not test: `SeorbSaveInstance`'s "anti-kick levels"/CSG fix, `CompleteSavePlace`'s GPS streaming coverage and binary Studio-openability, `RiseBlox`'s asset-fidelity claims. All are README statements only.
- **Not searched:** Codeberg/GitLab originals (`phoriah` Codeberg mirror, `centerepic/ussiprepass` on GitLab) — referenced by these repos but outside the GitHub-only scope requested; a follow-up pass could confirm whether the Codeberg USSI mirror is the same AGPL code (expected yes).

---

## 9. Source index (URLs · commits · licences, all checked 2026-12-20)

**USSI family**
- `https://github.com/rbxlx/UniversalSynSaveInstance` · HEAD `80f427d` (2026-11-27) · licence `https://github.com/rbxlx/UniversalSynSaveInstance/blob/main/LICENSE` (AGPL-3.0 + §7(b), 35,535 B) · annotated impl `https://github.com/rbxlx/UniversalSynSaveInstance/blob/main/Tools/saveinstance_indented.luau` (66,257 B) · dumper data `…/blob/main/Tools/Interesting%20Properties%20Behavior/Dump` · `…/blob/main/TODO/PropertyPatches.luau`.
- `https://github.com/astralsc/UniversalSynSaveInstance` · HEAD `257ae29` (2026-11-23, 561 commits) · `…/blob/main/saveinstance.luau` (222,659 B) · `…/blob/main/LICENSE` (34,873 B).
- `https://github.com/andrewexec/USSI-Redux` · HEAD `e575f99` (2026-12-02) · `…/blob/main/LICENSE` (34,741 B).
- `https://github.com/ledutuu/BetterSaveinstance-Complete` · HEAD `adb0805` (2026-10-08, 447 commits) · `…/blob/main/LICENSE` (34,869 B) · `…/blob/main/README.md`.
- `https://github.com/g0shtj0sh/CompleteSavePlace` · HEAD `1c66411` (2026-11-03) · `…/blob/main/LICENSE` (34,869 B) · `…/docs/PRESETS.md` (GPS streaming presets, referenced from README).
- `https://github.com/Son2k13bskb/SeorbSaveInstance` · HEAD `d4583d6` (2026-06-04) · `…/blob/main/LICENSE` (4,197 B, "MIT + USSI attribution").
- `https://github.com/RiseBlox/UltimateSaveInstance` · HEAD `950a710` (2026-11-28) · `…/blob/main/README.md` · no LICENCE file.
- `https://github.com/uken2525v3/Uken-SaveInstance` · HEAD `b8f684a` (2026-10-11) · `…/blob/main/LICENSE` (MIT, 1,067 B) vs README educational-only text.
- `https://github.com/twepro823-beep/D.E-save` · HEAD `8e4a272` (2026-06-10) · `…/blob/main/LICENSE` (MIT, 1,063 B).
- `https://github.com/Dino-V/SaveInstance` · HEAD `cc0c6eb` (2016-10-09) · no LICENCE file.
- `https://github.com/RealBeemo/SaveInstance` · HEAD `88b5a39` (2024-11-05) · no LICENCE file.
- `https://github.com/TheAdministratorEdits/SaveInstance` · HEAD `33febf9` (2025-02-04) · MIT; points at `https://github.com/stfulua/SaveInstance` (**404**).
- `https://github.com/HTDBarsi/saveinstanceV2` · HEAD `8edbd92` (2023-09-30) · no licence/readme.
- `https://github.com/Devraj2010isme/SaveinstanceScriptsArchive` (4★, pushed 2026-09-02) · no licence.
- `https://github.com/luau/UniversalSynSaveInstance` → **404** (the README's "PLEASE USE" target).

**Specs, libraries, tooling**
- `https://github.com/rojo-rbx/rbx-dom` · HEAD `9b2a1d2` (2026-12-16) · `…/blob/master/LICENSE.txt` (MIT, 1,080 B) · `…/blob/master/docs/binary.md` (49,151 B) · `…/blob/master/docs/xml.md` (31,379 B) · `…/tree/master/patches` · `…/tree/master/rbx_dom_lua/src` · `…/tree/master/rbx_binary/src`.
- `https://github.com/MaximumADHD/Roblox-File-Format` · HEAD `68f3f6e` (2026-12-18) · `…/blob/main/LICENSE` (MIT, 1,076 B) · `Plugins/GenerateApiDump/PropertyPatches.lua`.
- `https://github.com/MaximumADHD/Roblox-Client-Tracker` · `…/blob/roblox/Mini-API-Dump.json` (fetched at runtime by USSI; **no licence file**).
- `https://github.com/rojo-rbx/remodel` · `…/blob/master/LICENSE.txt` (MIT, 1,073 B); last push 2023-07-22.
- `https://github.com/Anaminus/rbxmk` · HEAD `8ea7575` (2023-02-14) · `…/blob/master/LICENSE` (MIT, 1,065 B).
- `https://github.com/tapple/pyrxbm` · HEAD `1c91143` (2024-01-10) · `…/blob/main/LICENSE` (MIT, 1,067 B).
- `https://github.com/Dekkonot/rbx-binary-format` · HEAD `9d2a092` (2020-07-28) · `…/blob/master/LICENSE` (MIT, 1,066 B) · `src/writer.lua`.
- `https://github.com/Dekkonot/rbx-instance-serializer` · HEAD `23f772f` (2022-04-25) · MIT · `src/API.lua`.
- `https://github.com/RobloxAPI/spec` · `…/blob/master/LICENSE` (CC-BY-SA 4.0, 20,135 B) · `formats/rbxl.md` (cited by USSI README).
- `https://github.com/rbxlx/SomeHub/blob/main/UniversalMethodFinder.luau` (3,192 B; **no licence file** in repo).

**Decompiler endpoints / libraries named only (not fetched)**
- `https://api.lua.expert/v1/decompile` (RiseBlox README), `https://lua.expert` (USSI credits), Konstant 2.1 (BetterSaveinstance README), unluau / Lonegladiator (RealBeemo README).
