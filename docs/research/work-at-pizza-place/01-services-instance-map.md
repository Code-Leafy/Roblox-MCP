# Work at a Pizza Place — 01 services & instance map (stored profile only)

Cell: `roblox-mcp--5xvyr-mxxc6buld9o` · Epic: `roblox-mcp--5xvyr-mxxc6btdvci` ·
Worker: GoldWolf (`muse-ember-1.1-free`) · Coordinator: WiseWolf

**Scope honoured:** stored profile/corpus data on the stale 140-tool harness
surface only. **No re-harvest, no remote firing, no teleport/mutation, no
Frost.** One `executor_status` check was made (§0); because no client was
attached, **no live verification was performed and every live-only tool
(`services_inventory`, `class_histogram`, `instance_tree`) was left uncalled
to avoid `client_offline` noise.** Claims are labelled **CONFIRMED** (directly
in a tool result or source line cited) or **INFERRED** (reasoned from cited
evidence). Place identity inherited from `00-bootstrap.md` §2: place `192800`,
universe `47545`, profile captured `2026-12-21T16:56:05.369Z`, schema 1.

Headline discovery of this slice: **the stored profile has no service
inventory at all** (`inventories.services = []`, report §5 "no data"), and the
46-entry list that *looks* like one is filed under `inventories.modules` —
it is the set of distinct `game:GetService("…")` string literals in the
corpus, folded in by the source analyzer. §1 proves this; §2–§4 then build
the service map from the script-path inventory, which is the only
service-level evidence actually stored.

## 0. Live-client check (once) — offline, stored-only verdict

`executor_status{}` (this run, once): `ok:true`, `clients: []`,
`bridge.connected:false`, `bridge.attached:false`, `capabilities:null`,
`clientKey:null`, port `8787`, `protocolVersion:"14"`,
`attachment.connectedClients:0 / attachedClients:0`. Durability note in the
same payload: state restored from the Lab#3 server's `state.json`
(`C:\Users\Artin\Documents\Projects\Lab#3\.roblox-mcp\state.json`),
`logCount:1155`, last loader lines dated 2026-12-21T16:39:02Z (the banned
bootstrap session, `00-bootstrap.md` §6).

Consequences, all **CONFIRMED** by `tool_search` + `executor_tools_status{summaryOnly:true}`
in this run:

- `services_inventory` and `class_histogram` exist server-side
  (`totalRegistered:140`) but are `enabled:false`, `kind:"client-job"`,
  and appear in the disabled list (77 enabled / 63 disabled,
  `authoritativeKey:null`). With no scan they cannot run.
- `game_dump` §6 bootstrap evidence agrees: its live sections
  (`class_histogram`/`services_inventory`/`remote_list`) all degraded to
  `null` + `client_offline` caveats while stored sections still returned.
- Asymmetry worth flagging: `instance_tree` reports `enabled:true`
  (`kind:"client-job"`) in the same `tool_search` while offline — gating
  that promises a live read the bridge cannot serve (see MCP Interview).

**Live instance truth for 192800 in this run: UNVERIFIED.** Everything below
is the harvest-time (2026-12-21T16:39–16:57Z, account `asdasfdgfh44`, job
`3bd28111-…`) stored snapshot, per `00-bootstrap.md` §2/§6. Sibling
`06-frost-cross-check.md` already established the current Frost client is a
different account/job at the same `place_version 4755`; that does not
retroactively verify this stored map live.

## 1. Service inventory

### 1.1 What the stored profile actually contains (CONFIRMED)

`game_profile{action:"get",placeId:192800}` (full shape, aggregated
server-side in-call): profile keys `schemaVersion, placeId, updatedAt,
meta, inventories, truncated, truncatedKinds, history`;
`updatedAt 2026-12-21T16:56:05.369Z`; `meta:{}` (empty — **no provenance
metadata was stored with the profile**).

| Inventory | Count | Content shape |
| --- | --- | --- |
| `scripts` | 956 | bare path strings, e.g. `game.ReplicatedStorage.MainModule` (no class/chars/lines — report §4 columns are empty for every row) |
| `remotes` | 116 | bare name strings (RemoteEvent 7 / RemoteFunction 4 / BindableEvent 3 / unknown 102 per report §2) |
| `urls` | 74 | URL strings |
| `services` | **0** | `[]` — report §5 renders verbatim: *"no data: no tree rendering supplied and no services recorded"* |
| `tags` | 0 | `[]` |
| `gui` | 0 | `[]` — report §8 likewise "no data" |
| `modules` | 46 | **service class names** (see §1.2) |
| `constants` | strings 10,000 / numbers 5,394 | `truncated:true`, `truncatedKinds:["constants.strings"]` (cap is the store default 10,000, `src/analyze/profile.ts:443`) |

History (`game_profile{action:"history"}`): first entry
`2026-12-21T16:55:48.809Z` with 937 scripts, then ~1 script/version per
second to the final 956 (`game_brief.historyTrend` agrees: `scripts +19`
in the last visible window, remotes pinned at 116 throughout). The profile
is the product of ~20 incremental ingest versions during the single
bootstrap harvest, not one atomic snapshot — early versions are partial
by construction.

`game_profile_report{placeId:192800}` (rendered markdown, 9 sections,
0 errors): §2 summary *"services: 0 · scripts: 956 · remotes: 116 (…)",
"modules: 46", "constants: strings 9999 · numbers 5394"*; §4 carries the
by-service script histogram used in §2 below; §5/§6/§8 are all "no data".
Note the 9,999 vs 10,000 strings discrepancy between report §2 and the
stored/history count (1-count, unresolved — MCP Interview).

`game_brief{placeId:192800}`: headline *"956 scripts, 116 remotes, 74 urls,
15394 constants"*; `placeTitleSource:"roblox_place_info"` resolved the real
title `🍕Work at a Pizza Place` (MB-20 behaviour working); caveat verbatim:
`"coverage: no capability scan for the effective client; research verdicts only"`.

`game_profile{action:"get",shape:"compact"}` returns only
`{counts, placeId, updatedAt, topRemotes}` — **no inventories at all**, so a
compact "service map" query cannot answer any service question (Interview).

### 1.2 The 46 "modules" are GetService literals, not modules (CONFIRMED mechanism, CONFIRMED content)

Stored `inventories.modules` (verbatim, 46): `AdService, AssetService,
ChangeHistoryService, Chat, CollectionService, ContentProvider,
ContextActionService, CoreGui, DataStoreService, Debris, DraggerService,
GamepadService, GroupService, GuiService, HttpService, Lighting,
LocalizationService, MarketplaceService, PathfindingService, PhysicsService,
Players, ProximityPromptService, RbxAnalyticsService, ReplicatedFirst,
ReplicatedStorage, RunService, ScriptContext, Selection, ServerScriptService,
ServerStorage, SocialService, SoundService, StarterGui, StudioService,
TeleportService, Terrain, TestService, Text, TextChatService, TextService,
TweenService, UserGameSettings, UserInputService, VRService, VoiceChatService,
Workspace` — i.e. the canonical Roblox service-class list, and **none** of the
place's actual require targets (`Library`, `Enums`, `GuiManager`, `MainModule`
are all absent) despite 182/152/111 inbound references to the first three
(`game_brief.entryPoints`).

Mechanism, in this worktree's source:

- `src/analyze/sourceAnalyzer.ts:449-455` — only **string/number-literal**
  `require(...)` targets are recorded, and `GetService("X")` string args are
  pushed into the *same* `requires` list with the same `{target,line}` shape.
  The place's dominant form `require(game.ReplicatedStorage:WaitForChild("Library"))`
  has an identifier after `(`, so it is **not** captured here at all.
- `src/analyze/profile.ts:529-541` — every `requires` target is folded into
  `acc.modules` (comment: *"requires targets are module/script names"*).
- Corpus spot-checks (this run, `scripts_search_corpus{placeId:192800}`):
  `GetService("AdService")` → 2 hits (`…PlayerGui.Gui.BuyPresent.BuyPresent:8`
  + StarterGui twin); `GetService("DraggerService")` → 1 hit
  (`game.ReplicatedStorage.Dragger.DraggerFramework.Implementation.DraggerContext_PluginImpl:37`);
  `GetService("VoiceChatService")` → 2 hits (`ChooseJob:45` ×2 copies);
  `GetService("TweenService")` → 151 hits. The 46 are simply every distinct
  service literal any harvested script references.

So: **CONFIRMED** — `inventories.modules` for this place is a
service-referenced-by-name list, and `inventories.services` is empty not
because no services exist but because nothing ever populated it (harvest's
`analyze()` in this tree, `src/tools.ts:4454-4461`, emits only
`sourceAnalysis`/`bytecode` — no discovery/services payload). Two
**INFERRED** corollaries: (a) any consumer reading "46 modules" as module
scripts is misled — the place's real module count is unrecorded in the
profile (scripts named `*.Library`/`MainModule` etc. are in `scripts`, and
`reference_graph` counts 1,026 require edges over the capped corpus, §5);
(b) the sibling `src/analyze/outline.ts:846` pass *does* distinguish
`kind:"service"` GetService entries — the information exists at outline
level and is conflated only in the sourceAnalyzer→profile path.

`services_inventory` tool itself (stale surface): *"Probe known services
with FindService only (optional explicit services list) from the loader;
client-side presence only"* (`tool_search`, `src/tools.ts:2564-2567`
passthrough). Its job result was never ingested into this profile (§6
bootstrap `game_dump` shows the probe failing `client_offline` at dump
time, and the harvest path above never stores a services payload).
**CONFIRMED gap:** there is no stored, queryable service-presence list;
§1.2's accidental list is the closest artefact and it proves reference,
not presence (e.g. it cannot tell whether `DraggerService` exists in the
DataModel — only that one plugin-impl script names it).

### 1.3 Class histogram — not stored (CONFIRMED absence)

No class counts exist in the profile: script entries are bare strings
(report §4 Class column empty on all 956 rows), and `class_histogram`
("*Count instances by class (and top-level service/child) from the loader
in one bounded pass; counts only*", `tool_search`) is a disabled client-job
with no stored payload (`game_explorer_report` is listed enabled precisely
because it can run offline **if** histogram/tree payloads are supplied —
none are stored for 192800). Any "instances by class" number for this place
would have to be fabricated; none is given here. The only class-level
counts available are for remotes (116 by inventoried class, §1.1) and the
coverage matrix's per-area verdicts (§5). Sibling `06` Frost-side counts
(1,675 remotes found live, 401 delivered) are a different universe
(live instances vs accumulated name inventory) and are not comparable —
see `06-frost-cross-check.md` D12.

## 2. Place structure per system area

Derived solely from `inventories.scripts` path prefixes
(`game_profile_report` §4 by-service line, recomputed and cross-checked
this run; sums verified: 522 + 215 + 99 + 120 = 956). **CONFIRMED** =
paths present in the stored inventory / corpus hits cited; replication
classifications are **INFERRED** from Roblox semantics + those hits, as
labelled per row. Script *classes* (LocalScript vs ModuleScript) are
**UNKNOWN** from stored data (bare strings, §1.3) — where a class is
asserted below it is inferred from usage and marked INFERRED.

| Area (DataModel service) | Scripts | What lives there (CONFIRMED paths) | Replication |
| --- | --- | --- | --- |
| `game.ReplicatedStorage` | 522 | `MainModule` subtree 238 (incl. the 187,949 B `MainModule` root, bootstrap §6); `LibraryFolder` 102; `Dragger` 75; `_v6FiRE_Additions` 32; `InGameExplorer_Shared` 8; `EditBar` 6; `DialogTrees` 5; `RagdollBuilder` 4; `RatPipeLevel` 2; `Supplies` 2; 48 singletons ×1 (58 top-level children total; e.g. `Library`, `Enums`, `Debug`, `Dialog`, `AnimationInfo`, `ChristmasEventConfig`, `ClothingIDs` (114,144 B), `Admins`, `Kit2010`, `Level`, `Localization`, `RemoveLoading`) | **CONFIRMED replicated** — client-visible by definition (harvested from client) |
| `game.Players.asdasfdgfh44` (local player) | 215 | `PlayerGui` 113 (incl. `ChooseJob.ChooseJob.ChooseJob`, `DialogueUI.DialogueHandler`, `WorkTool`, `Gui.BuyPresent.BuyPresent`); `PlayerScripts` 100 (`PlayerModule` 38, `FurnitureScriptOffloader` 30, `ReplicaMain` 4, `LocalMain` 188,818 B — largest corpus file, `FurnitureStreaming` 2, `RainScript` 2, `RbxCharacterSounds` 2, `WaterDetail` 2, + 20 singletons incl. `PlayerScriptsLoader`, `Teleport`, `VehicleLocal`, `ToolControlLocal`, `ProxyPromptInitializer`, `CornMazeChest`, `CountdownHandler`); `Backpack` 2 (`Shortcut.Shortcut`, `Snowball.SnowballLocal`) | **CONFIRMED replicated** (per-player copies) |
| `game.StarterGui` | 99 | `MainGui` 57; `GuiTop` 15 (incl. `GuiTop.Paycheck.Paycheck`, bootstrap §6 semantic-search hit `:26`); `GuiManager` 12; `Gui` 8; `ChooseJob` 2; `CountdownGui`, `DialogBubble`, `DialogueUI`, `FadeBlack`, `JoinFriends` ×1 each (10 top-level children) | **CONFIRMED present client-side** as templates; runtime copies appear under `PlayerGui` (113 vs 99 — the PlayerGui set is a superset, sibling `03` cites PlayerGui copies where both exist) |
| Other players (`<name>[nil-parented]`) | 120 across 20 players | Per-player character/Backpack staples: `Animate` ×20, `Backpack.Snowball.SnowballLocal` ×20, `RagdollLocal` ×20, `TrussClimbing` ×20, `Backpack.Shortcut.Shortcut` ×19, plus tool-specific tails (`Paint Bucket.PaintBucket` ×6, `Normal.PresentCamera` ×3, `Christmas Hand Bell.BellScript` ×2, `DeliveryBike.*`) | **CONFIRMED replicated but mis-pathed**: parent chain was `nil` at harvest, so paths lost their `game.Players.<name>.…` prefix — counts are of *copies*, not distinct scripts (bootstrap §6 already warns to filter these) |
| `game.Workspace` | 0 scripts pathed under it | Remote `game.Workspace.Main.RefreshJobsCompleted` CONFIRMED from corpus (`PizzaToolLocal:33` OnClientEvent-connect, `:73` FireServer — in `[nil-parented]` copies) | Area is live and remote-bearing, but **no Workspace-parented script paths were stored** — character scripts landed in the `[nil-parented]` bucket instead. Workspace instance content (map, furniture) is entirely absent from the profile (no tree was ever ingested, report §5) |
| `game.Lighting` | 0 | Property reads only: `Animate:40-42` saves `_G.OriginalFogEnd/Brightness/OutdoorAmbient = game.Lighting.…` (×20 copies) | **INFERRED** present-but-scriptless: Lighting is read by replicated character scripts; no scripts parented there were harvested (consistent with coverage `lighting_atmosphere: covered` for the service generally) |
| `game.ReplicatedFirst` | 0 scripts under it | `game.ReplicatedStorage.RemoveLoading:4` calls `game.ReplicatedFirst:RemoveDefaultLoadingScreen()` (corpus hit); `GetService("ReplicatedFirst")` in `InGameExplorer_Shared.…Maid.GetPromiseLibrary:3,10` | **INFERRED** stock loading-screen service in use; no custom ReplicatedFirst scripts in inventory |
| `game.ServerScriptService` | 0 | Referenced only: `GetService("ServerScriptService")` in `…Maid.GetPromiseLibrary:5,12` and `game.ReplicatedStorage.Kit2010:661` (shared-library code, 18 corpus hits for the string) | **INFERRED server-only** — standard server container; zero harvested scripts under it is itself the evidence (a client harvest cannot see server scripts) |
| `game.ServerStorage` | 0 | `DialogueHandler:392-397` (PlayerGui): `if game.ServerStorage:FindFirstChild("NodePresets", true) then … :Destroy() … NodePresets.Parent = game.ServerStorage` | **INFERRED server-only storage in active use** — client code guards with `FindFirstChild(…, true)` and re-parents *into* it, i.e. the client expects it to usually be absent/nil client-side (13 corpus hits, all in this pattern) |
| Engine services (the other ~40 of §1.2: `DataStoreService`, `HttpService`, `MarketplaceService`, `TeleportService`, `SoundService`, `TextChatService`, `CollectionService`, `CoreGui`, …) | 0 each | Absence from a client harvest; `tags:0` additionally means no CollectionService tags were recorded (either unused or never probed — indistinguishable stored-side) | **INFERRED**: present as engine services (FindService would succeed for the standard set), but no game content under any of them is evidenced in stored data. `CoreGui` scripts are the coverage matrix's sole `impossible` cell (§5) |

Entry-point shape (CONFIRMED via `game_brief.entryPoints`, from the capped
500-script graph — §5 caveat applies): the place boots through
`ReplicatedStorage:WaitForChild("Library")` (182 inbound),
`WaitForChild("Enums")` (152), `PlayerGui:WaitForChild("GuiManager")` (111),
`WaitForChild("Debug")` (41), `WaitForChild("Dialog")` (35),
`ReplicatedStorage.AnimationInfo` (21), `CommonUtils:WaitForChild("FlagUtil")`
(15), `WaitForChild("ChristmasEventConfig")` (10) — i.e. a
ReplicatedStorage-resident shared library + enums core, a PlayerGui-side
GuiManager, and per-feature singleton modules waited on by name. INFERRED
sequencing: `Library`/`Enums` are required by everything (hence the
inbound counts), `MainModule` (238 descendant scripts) is the main game-logic
subtree, `Dragger` (75) is the furniture-placement editor framework
(corpus-confirmed `DraggerFramework`), and `InGameExplorer_Shared` is a
third-party explorer tool shipped inside the place (its `Maid`/`Promise`
modules are the source of several §1.2 service literals).

## 3. Naming conventions & counts/sizes

- **CONFIRMED path form:** every stored script path is dot-form
  `game.<Service>.<Child>.<Grandchild>` (spaces preserved verbatim in
  descendant names: `Backpack.Paint Bucket.PaintBucket`,
  `Customization.Poster's…` style segments such as `Decal2.0Client` under
  `MainModule.Customization.Poster` — dots *inside* names exist, so naive
  `split(".")` parsing of deep paths is lossy below the service level;
  sibling `03` cites paths as stored for this reason).
- **PascalCase service/module naming** throughout (services §1.2; RS
  children `LibraryFolder`, `ChristmasEventConfig`, `ClothingIDsExtended`);
  one typo fossil worth preserving when citing: `ABExperiements` (sic) in
  ReplicatedStorage. Username segments are verbatim Roblox usernames
  (`asdasfdgfh44`, `Dooddleeeee`, …); `[nil-parented]` is a harvester
  annotation suffix, not a real instance name.
- **Counts reconciliation (CONFIRMED arithmetic):** profile scripts 956 =
  RS 522 + Players(local) 215 + StarterGui 99 + nil-parented copies 120.
  Distinct *logical* scripts are fewer: the 120 nil-parented entries are
  ~5–6 archetypes × 20 players, and StarterGui∩PlayerGui duplicates
  (ChooseJob, DialogueUI, …) double-count templates vs runtime copies.
  Corpus on disk (bootstrap §6, server state dir of the Lab#3 primary):
  **981 files / 4,692,827 B** for 192800 (whole corpus dir 1,065 files /
  5,349,733 B incl. `index.json` 317,457 B); this run's
  `scripts_search_corpus` reports `scannedBytes: 4,694,347` consistently
  (Δ1,520 B vs the disk figure — unresolved, likely index/rounding of the
  scan set; noted, not chased). Profile file itself 6,999,007 B
  (bootstrap §6).
- **Largest known scripts (CONFIRMED, bootstrap §6 corpus listing):**
  `game.Players.asdasfdgfh44.PlayerScripts.LocalMain` 188,818 B;
  `game.ReplicatedStorage.MainModule` 187,949 B; `…ClothingIDs` 114,144 B.
  Per-script chars/lines are **not** in the profile (report §4 empty
  columns) — sizes exist only as corpus-file facts, not profile fields.
- **Constants:** strings capped at 10,000 (`truncatedKinds:["constants.strings"]`,
  cap `src/analyze/profile.ts:443` default 10,000; history summaries show
  `constants.strings:10000` while report §2 prints 9,999 — see Interview),
  numbers 5,394 uncapped-so-far. 74 URLs inventoried (report §7 lists
  roblox.com thumbnail endpoints; 30 more truncated in render).

## 4. Path index (canonical citations for sibling slices)

Adopted convention (compatible with `03-remotes-economy.md` abbreviations;
full `game.` forms given here to be unambiguous):

| Abbrev | Expands to | Notes |
| --- | --- | --- |
| `⟨RS⟩` | `game.ReplicatedStorage.` | 522 scripts; `⟨RS⟩MainModule` (238 below it), `⟨RS⟩Library`, `⟨RS⟩Enums`, `⟨RS⟩Debug`, `⟨RS⟩Dialog`, `⟨RS⟩AnimationInfo`, `⟨RS⟩ChristmasEventConfig`, `⟨RS⟩RemoveLoading`, `⟨RS⟩ClientErrorOccured` (sic, remote name) |
| `⟨PG⟩` | `game.Players.asdasfdgfh44.PlayerGui.` | Local-player GUI copies; cite these over StarterGui twins (sibling `03` does the same) |
| `⟨PS⟩` | `game.Players.asdasfdgfh44.PlayerScripts.` | `⟨PS⟩LocalMain`, `⟨PS⟩PlayerModule.…`, `⟨PS⟩FurnitureScriptOffloader.…`, `⟨PS⟩ReplicaMain.…` |
| `⟨BP⟩` | `game.Players.asdasfdgfh44.Backpack.` | Only 2 scripts stored (`Shortcut`, `Snowball`) |
| `⟨SG⟩` | `game.StarterGui.` | Templates: `⟨SG⟩MainGui` (57), `⟨SG⟩GuiTop.Paycheck.Paycheck`, `⟨SG⟩GuiManager`, `⟨SG⟩ChooseJob.ChooseJob.ChooseJob`, `⟨SG⟩DialogueUI.DialogueHandler` |
| `[nil]⟨name⟩` | `<name>[nil-parented].` | Other players' character/Backpack copies, parent prefix lost at harvest; e.g. `[nil]Littleaeiel.B5.PizzaToolLocal` (paths carry an opaque `B5`/`A1` segment in some copies — cite verbatim, do not "fix") |
| `⟨WS⟩` | `game.Workspace.` | No stored scripts; known instance: `⟨WS⟩Main.RefreshJobsCompleted` (RemoteEvent) |

Server-side areas (`game.ServerScriptService`, `game.ServerStorage`) have
**no citable script paths** — referenced-only (§2). Any sibling claim of a
server script path for this place is necessarily inferred from client
call sites, and should be labelled as such.

## 5. Coverage caveats & unknowns

**Coverage matrix (CONFIRMED this run):** `coverage_report{}`
(no client arg) → 120 cells = 12 areas × 10 content types; areas:
Workspace, Lighting, Players + PlayerGui, ReplicatedStorage,
ReplicatedFirst, StarterGui, StarterPlayerScripts, SoundService,
TextChatService, CoreGui, TeleportService, CollectionService.
Effective verdicts **without a capability scan**: **89 covered / 30 gated /
1 impossible** (`percentCoveredOfPossible:74.79` = 89/119), with the
verbatim caveat *"no capability scan for the effective client; showing
research verdicts only (gated cells are not upgraded)"* and
`clientKey:null`. The single impossible cell: **CoreGui × scripts_bytecode**
(*"CoreGui internals are CoreScripts… not exposed even to executor script
functions"*). Gated cells concentrate as CoreGui 7/10, TextChatService 3/10,
and 2/10 in every other area (the recurring `scripts_bytecode`
[decompile/getscriptbytecode] + `remotes_out`
[hookmetamethod/hookfunction] pair, `src/analyze/coverage.ts:944-971`
any-of semantics).

**Scan-dependence is the big caveat (CONFIRMED by contrast):** the
bootstrap `game_dump` (§6) ran `coverage` *with* the Frost scan attached
(137 APIs present) and reported **119 covered / 1 impossible** — the same
matrix, with 30 gated cells upgraded because their `requires` were
satisfied. So "coverage: 89/120" vs "119/120" are both honest answers to
different questions (research verdicts vs capability-effective verdicts);
any citation must say which. This slice's matrix is the research-verdict
one because no client is attached (§0). Neither number says anything about
192800 specifically — the matrix is place-independent research data
(`src/analyze/coverage.ts`); it bounds what *could* be observedlive, not
what *was*.

**Graph cap caveat (CONFIRMED):** `reference_graph{action:"summary",
placeId:192800}` this run: `scripts:500, remoteCalls:433,
distinctRemotes:87, requires:1026`, caveats only for the `ChangeFace`
caller-list cap and 98 excluded local-callee call sites
(`Network, loaded, loaded2…` — the dispatcher indirection sibling `03`
centres on). The 500 is `loadCorpusScripts`' default cap
(`src/tools.ts:1865,1874`: `cap = limit ?? 500`; `reference_graph` at
`src/tools.ts:5892` passes `Math.max(limit,500)` only when a limit is
given, else the 500 default; `dead_remotes` at `:6021` loads with the same
default). Corpus holds 981 files for the place, so **481 scripts — including
their remote calls and requires — are silently absent from every
graph-derived count in this epic**, and no caveat names the cap. Entry-point
inbound counts in §2 inherit this truncation.

**Other caveats/unknowns:**

- Harvest prefix truncation: some corpus sources may be prefixes only
  (bootstrap §6/§8; per-script `truncated` flags were in the lost harvest
  response). Corpus-search completeness for very large scripts is bounded
  accordingly; `LocalMain`/`MainModule` at ~188 KB are the exposed cases.
- Profile `meta:{}` — no harvest provenance (tool versions, job id,
  clientKey) was persisted with the profile; provenance lives only in
  `00-bootstrap.md` prose. Future profiles should stamp it (Interview).
- Script classes, GUI inventory, tags, services, instance tree, class
  histogram: **all unrecorded** (§1) — the "instance map" half of this
  deliverable's title is, stored-side, a script-path map only.
- Whether `inventories.services` was ever intended to be filled by
  `game_dump`'s live `services_inventory` section upstream (i.e. is the
  empty field a stale-server wiring bug or a design gap?) — UNKNOWN from
  stored data; this tree's harvest path provably never writes it (§1.2).
- The 1,520-byte `scannedBytes` delta and the 9,999-vs-10,000 strings
  count (§3) — small, unresolved, recorded rather than explained away.
- Live state of place 192800 today (instances, streaming, current server
  population): UNVERIFIED in this slice (§0). Nothing here should be cited
  as current live truth.

## MCP Interview

### Bugs

- **Profile `modules` inventory is service names, not modules (this
  slice's headline).** Repro: `game_profile{action:"get",placeId:192800}` →
  `inventories.modules` has 46 entries, all canonical service class names;
  `inventories.services` is `[]`; `game_profile_report` §2 therefore prints
  *"modules: 46"* and §5 *"no data"*. Expected: `modules` = the place's
  ModuleScripts / require targets (`Library`, `Enums`, …), `services` =
  the service-presence probe. Actual: `GetService("X")` literals are folded
  into `requires` by `src/analyze/sourceAnalyzer.ts:453-454` and then into
  `modules` by `src/analyze/profile.ts:531-541`, while the dominant
  `require(game.ReplicatedStorage:WaitForChild("Library"))` form is not
  captured as a string target at all (`sourceAnalyzer.ts:449` requires a
  string/number token). File:line as cited. Workaround cost this slice:
  ~4 corpus queries to prove provenance + manual path-prefix recomputation
  for the whole service map.
- **`game_profile_report` §5 derives nothing from data it already has.**
  Repro: report §4 computes a by-service script histogram from the same
  `inventories.scripts` paths, yet §5 renders *"no services recorded"*
  instead of that histogram. Expected: §5 headed by the §4 service counts.
  Actual: two sections, one useful, one empty, over identical input.
  Owning code: `src/analyze/report.ts` (services section consumes only
  `inventories.services`).
- **`reference_graph` summary hides its 500-script cap.** Repro:
  `reference_graph{action:"summary",placeId:192800}` →
  `summary.scripts:500` with caveats naming only the `ChangeFace` caller
  cap and local-callee exclusions; corpus holds 981 files. Expected:
  `corpusTotal/loaded/truncated:true` in the summary. Actual: 500 reads
  as a total. Owning code: `loadCorpusScripts` cap `src/tools.ts:1874`,
  callers at `:5892` (graph) and `:6021` (`dead_remotes` — same silent
  truncation upstream of sibling 03's dead-remote verdicts).
- **Script rows carry no class/size in the profile.** Repro: report §4
  Class/Chars/Lines columns empty on all 956 rows; `inventories.scripts`
  entries are bare strings. Expected (report template promises columns):
  class + source length per script at ingest. Actual: the harvest knows
  both (it decompiled each source) but stores neither. Owning surface:
  profile schema/ingest (`src/analyze/profile.ts` `StringKind` scripts).
- **`shape:"compact"` on `game_profile get` strips the inventories a
  service-map question needs.** Repro: compact get → only
  `{counts,placeId,updatedAt,topRemotes}`. Expected: compact = same
  inventories, shorter encoding (cf. `instance_tree shape:"compact"` digest).
  Actual: all path-level evidence gone; the caller must re-fetch full
  (which for a 7 MB profile is a context firehose — mitigated here only
  by aggregating inside the execute call).
- **Constants count disagrees with itself by one.** History summaries and
  the stored inventory say `constants.strings:10000`; report §2 prints
  `strings 9999`. Minor, but a profile report should not contradict its
  own store. Owning code: `src/analyze/report.ts` summary rendering
  (likely a dedupe the history path doesn't apply) — unconfirmed.
- **Gating asymmetry while detached:** `tool_search` reports
  `instance_tree enabled:true` (`kind:"client-job"`) but
  `services_inventory`/`class_histogram enabled:false` in the same
  no-scan state. Expected: uniform disabled-with-reason for client-jobs
  when `authoritativeKey:null`. Actual: one live-read tool advertises
  enabled; calling it can only fail `client_offline`.

### Inconsistencies

- Three tool counts again (bootstrap § Interview): live server 140
  registered; `executor_tools_status{summaryOnly:true}` 77 enabled/63
  disabled with `authoritativeKey:null`; this worktree's tree registers
  more (Epic 1/2 tools absent here). `services_inventory` is simultaneously
  "registered", "disabled", and (§1.2) the presumed source of the
  mis-filed `modules` list — three different truths depending on surface.
- `coverage_report` verdict totals flip 89-covered ↔ 119-covered purely on
  whether a capability scan exists (§5), with the distinguishing caveat
  present but easy to miss (`clientKey:null` + one caveat string). The
  bootstrap's "119 covered, 1 impossible" and this run's "89/30/1" will
  read as contradictions to a skim-reader.
- `executor_status` while offline returns `ok:true` with empty clients
  (healthy-shape) — the *actionable* signal ("paste the loader…") lives in
  `bridge_attach` (bootstrap §3.2). This run's status payload also proves
  the context-economy point again: 20 `recentLogs` including multi-hundred-
  char 135 MB saveinstance progress blobs from 2026-12-20, plus a 30-entry
  `auditTail`, all to answer "nobody is attached".
- Profile `meta:{}` empty vs bootstrap's rich provenance in prose: the
  store *can* carry meta (`profile.ts:680-684`) but the harvest ingest
  path didn't stamp clientKey/jobId/harvest id.
- `scannedBytes` 4,694,347 (corpus queries) vs 4,692,827 B (corpus disk
  listing, bootstrap §6): Δ1,520 B unexplained.

### Missing

- **No server-side service-map query over the stored profile.** Capability
  gap: answering "which services, how much under each" required fetching
  the full 956-string inventory and re-deriving prefixes by hand.
  Workaround used: `game_profile get` + in-call aggregation. Call cost:
  1 huge payload (contained by aggregating inside the tool call) + manual
  recount against report §4. Proposed tool below.
- **No stored class histogram / instance tree per place.** `game_explorer_report`
  runs offline only if payloads are supplied; nothing persists a
  histogram/tree beside the profile, so "instance map" questions have no
  stored answer at all (§1.3).
- **No corpus-size/graph-load disclosure.** `reference_graph` summary
  cannot say "981 stored, 500 loaded" (see Bugs); `scripts_search_corpus`
  *does* echo `scannedBytes`, so the corpus side is honest — the graph
  side is not.
- **No `summaryOnly` shape on `executor_status`.** Bootstrap asked for it;
  still absent on the 140 surface. Workaround: read `executor_tools_status{summaryOnly:true}`
  instead and accept the `executor_status` payload when identity fields
  (protocol/port) are needed. Cost: ~10–20 KB of stale logs per check.
- **Traversal cost has no stored shortcut:** `instance_tree` is live-only
  with a 10 s result cache; there is no persisted tree to re-read after
  the client dies (exactly this slice's situation). A bounded tree ingested
  into the profile at harvest/dump time would have made §2's Workspace row
  answerable instead of "0 scripts pathed, content unknown".

### Wishlist

- `game_profile_report` §5 synthesises services from `inventories.scripts`
  prefixes when `inventories.services` is empty (with a "derived" label).
- Profile ingest stamps `meta.provenance` (clientKey, jobId, harvest id,
  server dist watermark) automatically.
- `reference_graph` summary gains `corpusTotal`, `loaded`, `truncated`.
- `executor_status{summaryOnly:true}`: `{attached, clients, protocol,
  capabilitiesPresentCount, scannedAt}` only.
- Uniform client-job gating while detached: `enabled:false` + reason
  `no_client_attached` for every `kind:"client-job"` tool, `instance_tree`
  included.

### Proposed tools

- `service_profile_map{placeId, groupNilParented?:boolean}` — gate:
  server-side, always listed (no client). Behaviour: over the stored
  profile, return per-service script counts, top-children histogram per
  service, nil-parented roll-up, and the GetService-literal list *labelled
  as such* (split out of `modules`); never fabricates classes. Owning
  file: `src/tools.ts` over `GameProfileStore` (`src/analyze/profile.ts`),
  rendering helpers in `src/analyze/report.ts`. (Fix companion: stop
  folding `GetService` into `requires` in `sourceAnalyzer.ts:453`, or tag
  `{kind:"service"}` there as `outline.ts:846` already does, and fold only
  `require` targets into `modules`.)
- `profile_histogram{placeId}` — gate: server-side. Behaviour: persisted
  class/service histogram ingested at harvest/dump time (from the live
  `class_histogram` job when available); `{stored:false}` typed miss
  otherwise. Owning file: `src/tools.ts` + profile store inventories
  (`src/analyze/profile.ts` new kind `histogram`).
- `executor_status` `summaryOnly` shape (no new tool): args
  `{summaryOnly:true}`; gate: server-side. Owning file: `src/tools.ts`
  (`executor_status` handler). Behaviour as in Wishlist.

### Context economy

- `executor_status` remains the worst offender (see Inconsistencies):
  this run's single offline check returned ~20 log entries (several
  300-char JSON blobs from a prior saveinstance) + 30 audit rows.
  `executor_tools_status{summaryOnly:true}` is the model to copy: exact,
  tiny, and it answered the enablement question in one line.
- `game_profile{action:"get"}` full shape is a 7 MB-class payload; the
  only reason this slice survived it is aggregating **inside** the
  execute block and returning counts. `shape:"compact"` overshoots in
  the other direction (no inventories). A middle shape
  (`shape:"inventories-summary"` = counts + per-service prefixes +
  samples) is the missing rung.
- `game_profile_report` at ~6.5 KB rendered is well-sized, but spends
  ~1/3 of it on a remotes table truncated mid-alphabet ("…truncated 60
  more (budget)") and §7 URLs — for service questions those bytes are
  noise. Section-selective rendering (`sections:["services","scripts"]`)
  would cost little to add.
- `coverage_report` returns all 120 cell reasons verbatim (~15 KB+);
  the actionable subset is the summary + gated/impossible list. A
  `verdictsOnly:true` projection (like `remote_list`'s `summaryOnly`)
  fits the existing pattern.
- Worked well: `tool_search` — one call answered existence + enablement +
  kind for `services_inventory`/`class_histogram`/`instance_tree` and
  `totalRegistered:140` in passing; `game_brief` headline+counts+entryPoints
  is the right density for orientation; `scripts_search_corpus` echoing
  `totalHits/scannedBytes/truncated` on every call made the corpus-size
  claims in §3 checkable at zero extra cost.

### Worked well

- `game_brief` place-title resolution via `roblox_place_info`
  (`placeTitleSource` echoed, real emoji title) — the MB-20 fix holding.
- Honest degradation everywhere this slice needed it: profile report
  says "no data" instead of inventing services; coverage prints its
  no-scan caveat instead of upgrading silently; corpus tools echo
  truncation fields on every response.
- `reference_graph` caveats for `ChangeFace` caller-cap and the 98
  excluded local-callee sites are genuinely useful (they pointed straight
  at the Network dispatcher sibling 03 analyses) — the machinery for
  disclosure exists; it just doesn't cover the 500 cap.
- Profile history (`action:"history"` + brief trend) made the incremental
  ingest visible after the fact — 937→956 scripts with stable remotes —
  salvaging provenance the lost harvest response (§6 bootstrap) couldn't.
