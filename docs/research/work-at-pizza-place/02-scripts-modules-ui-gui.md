# Work at a Pizza Place — 02 scripts, modules, UI/GUI (corpus-only RE)

Cell: `roblox-mcp--5xvyr-mxxc6bv096o` · Epic: `roblox-mcp--5xvyr-mxxc6btdvci` ·
Worker: PureDawn (`muse-ember-1.1-free`) · Coordinator: WiseWolf

Place identity inherited from `00-bootstrap.md`: placeId 192800, universe
47545. Corpus: 981 source files / 4,692,827 bytes for the place (bootstrap
§6), queried server-side only. **No re-harvest, no remote firing, no
teleport/mutation, no Frost/live client** in this slice.

Surface note: this session's Code Mode `roblox` catalog is the stale 140-tool
surface (bootstrap §4): `executor_tools_status{summaryOnly:true}` →
`enabledCount 77, disabledCount 63`, with `script_outline` in the disabled
list. `scripts_search_corpus` and `reference_graph` **are** in the enabled
set and were used throughout; no corpus-source outline tool is available on
this surface, so outlines below are reconstructed from search hit paths +
`reference_graph` edges only.

Confidence labels: **High** = substring + graph agree, or full-scan zero;
**Medium** = one source only; **Low** = inferred.

## 1. Module graph / entry points

### 1.1 Graph totals: default cap vs full corpus (measured this slice)

`reference_graph{action:"summary",placeId:192800}` default vs `limit:1000`:

| Metric | default (loaded 500) | `limit:1000` |
| --- | --- | --- |
| scripts | 500 | 982 |
| remoteCalls | 433 | 593 |
| distinctRemotes | 87 | 103 |
| requires | 1,026 | 1,559 |
| localCalleeCalls (excluded) | 98 | 152 |
| Dialog calls | 6 | 10 |
| PlayerAction calls | 22 | 26 |

Mechanism (verified in this worktree's src, read-only): the handler loads
scripts via `loadCorpusScripts(placeId, Math.max(limit,500))`
(`src/tools.ts:5892`), and that loader defaults its cap to 500
(`src/tools.ts:1874`, first-N entries win). `limit` therefore does double
duty — it raises the load cap **and** slices result lists — and neither the
summary nor the caveats echo loaded-vs-corpus counts. At default the graph
silently covers ~51% of the 981-file corpus, ~73% of remote call sites and
~66% of require edges. Top remotes at full load: `ChangeFace` 50, `Clicked`
50 (both caller-list-capped), `AnimationStopped` 42, `PlayerAction` 26,
`AnimationStarted` 21, `Petting` 16, `Dialog` 10.

### 1.2 Entry points

| Entry candidate | Evidence | Confidence |
| --- | --- | --- |
| `game.Players.<player>.PlayerScripts.LocalMain` | largest corpus file (188,818 B, bootstrap §6); PlayerScripts root script | Medium (size+location; graph `script` query returned `calls:[]; requires:[]` at the default cap and again at `limit:1000` (re-queried) — see §5) |
| `game.ReplicatedStorage.MainModule` | 187,949 B (bootstrap §6); `local MainModule = {}` at line 3; graph@1000 requires: `Debug` :4, `Enums` :5, `_AssetInfoTypes` :7, `Library` :6690/:6738; subtree holds feature clients (e.g. `MainModule.Seats.Massage Chair.MassageChairClient`) | High |
| `game.Players.<player>.PlayerScripts.ReplicaMain` | :5 `require(ReplicatedStorage.ReplicaController)` — replication bootstrap | Medium |
| PlayerModule (`PlayerScripts.PlayerModule.CameraModule` :36, `.ControlModule` :15) | standard Roblox character-control entry, `require(CommonUtils:WaitForChild("FlagUtil"))` | Medium |
| StarterGui roots (`game.StarterGui.*`, cloned into PlayerGui at runtime) | every GUI below exists twice in corpus at identical lines (e.g. Paycheck :26/:209/:216 in both copies) | High |

### 1.3 How scripts find each other (five mechanisms, all corpus-visible)

1. **Custom loader `Library:Load(name)` — the dominant pattern.** Scripts
   first `require(game.ReplicatedStorage:WaitForChild("Library"))`
   (`GuiTop.AssetPicker.AssetPicker:3`, `AssetLibraryManager:3`,
   `LibraryFolder.Utilities.Utility:3`), then bind shared modules to
   anonymous locals: `local loaded = Library:Load("Utility")`,
   `loaded2 = Library:Load("SoundFX")`, `loaded3 = Library:Load("Queue")`
   (`[nil-parented].Animate:4-7`; same shape in `PresentCamera:5`,
   `SnowballLocal:6`). Substring `local loaded` → **447 hits**. These
   `loaded*` callees are exactly the names `reference_graph` excludes as
   low-confidence local callees (152 sites at full load) — i.e. the graph is
   structurally blind to the game's main module-loading idiom.
2. **Direct `require` of an instance (sibling or service path).**
   `require(script:WaitForChild("Slider"))` etc. — substring
   `require(script` → **147 hits**. Hub example: `PlayerGui.GuiManager:11-19`
   requires eight widget children (Slider, RadialMenu, TabGroup, ListView,
   ToggleButton, TextInput, DropdownMenu, Window); `GuiManager.ListView:7`
   → `ListItem`; `GuiManager.TabGroup:8` → `Tab`.
3. **PlayerGui singleton instances** (cloned from StarterGui): UI modules
   are fetched by instance path, not passed around —
   `require(PlayerGui:WaitForChild("GuiManager"))`
   (`[nil-parented].Backpack.Shortcut.Shortcut:8`, `PresentCamera:13`) and
   `PlayerGui:WaitForChild("UIEvents")` (**343 hits**).
4. **Shared data modules in ReplicatedStorage**: `Enums` (job definitions,
   e.g. `QuickDelivery` `Enums:104`; menu gating `DisabledMenuElements =
   {"Catalog","Teleport","Upgrade","Emotions"}` `Enums:366`),
   `CustomerDialog` (dialogue tables, `CustomerDialog:6`), `FriendJoiner`
   (`ChooseJob.ChooseJob:6`).
5. **Dotted `workspace.*` remote paths**: `workspace.Main.GivePaycheck:
   FireServer(...)` (`Paycheck:256`), `workspace.Main.ChangeFace:FireServer`
   (`Animate:270`), `workspace.Dialog` (NPCDialog, §3). Substring
   `:FireServer(` → 490 corpus-wide hits vs 593 graph call sites at full
   load (different counting units; consistent direction).

Graph limitation (High): `reference_graph` requires edges whose target is a
`WaitForChild("X")` expression are emitted with `targetKind:"unknown"`
(e.g. MainModule → `game.ReplicatedStorage:WaitForChild("Library")`), so
dynamic requires do not resolve to module nodes without a resolver pass.
Only literal dotted targets get `targetKind:"path"`.

## 2. Chunk architecture

- **Not one joined chunk.** The corpus is 981 separate decompiled script
  files (bootstrap §6); each Roblox script is its own Luau chunk closing
  over its requires. There is no concatenate-and-share-globals layer, and
  substring `getgenv` → **0 hits** (full scan, §4). Sharing is by
  `require` return values (mechanisms §1.3) and by instance-tree singletons
  under PlayerGui/ReplicatedStorage.
- **Duplication is the corpus's structural tax.** StarterGui scripts exist
  twice (template + per-player PlayerGui clone) at identical lines, and
  ~120 `[nil-parented]` per-player character/backpack scripts repeat per
  player (bootstrap §6: `Shortcut.Shortcut:6-8` appears once per player).
  Raw hit counts are inflated accordingly (`PlayerGui` substring: 897 hits,
  truncated). Any "fix the GUI script" operation must hit both copies.
- **Hub modules:** `Library` (custom `:Load` loader, §1.3.1),
  `GuiManager` (widget library, §1.3.2), `UIEvents` (BindableEvent module,
  §3), `Enums` (shared tables). `MainModule` is a plain table module
  (`local MainModule = {}`) whose subtree carries feature clients; its own
  graph `calls` list is empty even at full load (remote firing lives in
  children / `loaded*` callees), while its `requires` resolve at
  `limit:1000` (§5).
- **Confidence:** High for "no joins / no genv sharing" (zero-hit full
  scans, §4); Medium for hub roles (single-source snippets).

## 3. GUI inventory tied to backing modules/remotes

| GUI surface | Corpus path (StarterGui copy + PlayerGui clone unless noted) | Backing module / mechanism | Backing remote(s) | Conf. |
| --- | --- | --- | --- | --- |
| Paycheck popup | `GuiTop.Paycheck.Paycheck` (`GuiTop` fetched :14; CashOut button :26, click-wait :216; kind table :44-45 incl. `"Uncashed Paycheck"`) | `GuiManager` special-cases it (`GuiManager:177`: never auto-closed as a Window) | `workspace.Main.GivePaycheck:FireServer(p2,p3)` :256; replies via `GivePaycheck.OnClientEvent` :278 and twin `GivePaycheck.GivePaycheck.Event` :279 → `ShowCheck` | High (substring + graph `GivePaycheck` agree) |
| PaycheckCounter (notification HUD) | `MainGui.Notifications.PaycheckCounter.PaycheckCounter` (`PaycheckAmount` child :12, resize/move :38-40); sibling `NeonCandyCaneLimit` repositions parented to it :5-43 | display-only in observed lines | none found this slice | Medium |
| ChooseJob (job-select menu) | `ChooseJob.ChooseJob.ChooseJob` (semantic top hit, score 47.8 under query `"choose job select role cashier cook delivery join department"`; matched terms choose/job/cashier/cook/delivery/join, hit at :6) | `require(game.ReplicatedStorage:WaitForChild("FriendJoiner"))` :6 | `workspace.Main.ChooseJobAgain.OnClientEvent` :566 (empty handler — re-opener stub) | Medium |
| WorkTool (job HUD) | `PlayerGui.WorkTool` | `loaded:SendData("GetJobsCompleted","PlayerChannel",10)` :42 — Library channel API, graph-invisible | via Library `SendData` (remote identity inside Library, untraced) | Medium |
| NPCDialog / CustomerDialog | `MainGui.Prompts.CustomerDialog.NPCDialog`; data in `ReplicatedStorage.CustomerDialog` (`DeliveryHalloween` :4, candy line :6); sibling `DialogueUI.DialogueHandler` (`MainFrame` :6) | CustomerDialog tables drive choices | client→server `workspace.Dialog:FireServer` NPCDialog :56/:71/:354/:384 (2-3 args); server→client `ReplicatedStorage.Dialog` fires `workspace.MessageService.Dialog` :54/:111 (5-7 args). Graph full-load: Dialog ×10 | High |
| GuiManager widget library | `GuiManager` + children Window/DropdownMenu/ListView(+ListItem)/Slider/TabGroup(+Tab)/TextInput/ToggleButton/RadialMenu | hub module §1.3.2; `Window` itself subscribes to UIEvents :19 | — (local widgets) | High |
| UIEvents bus | `PlayerGui.UIEvents` module (343 substring hits) | BindableEvents consumed as `UIEvents.WindowVisibilityChanged.Event:connect(...)` (`EditBar:362`, `Mailboxes:90`, `PlushiePromo:41`), `SliderMoved.Event:connect` (`Settings:146`), `WindowManuallyClosed.Event:Wait()` (`EditBar:116`) | client-local only; no `:Fire` on the module found (`UIEvents:Fire` → 0) — producers presumably fire child Bindables | High |
| MainGui.Menu panels | `Menu.CoinCounter.CandyCanes.CandyCaneCounter` (GuiTop visibility gate :206-211), `Menu.Pet.PetPanel.PetPanel` (GuiTop children PetStats/PetList/PetHats/PetDaycare :46-55), `Menu.AvatarEditor.AvatarEditor`, `Menu.ChatWindow.ChatWindow` (`require(script.ChatVisibility)` :25, `ChatEntry` :26), `Menu.Inventory.Inventory` (:67), `GuiTop.Catalog.Catalog`, `Gui.Settings/Mailboxes/Morph/BuyPresent/EditBar/ManagerPowers` | each requires GuiManager widgets + UIEvents; GuiTop is the shared overlay parent for popups | per-panel remotes not traced this slice (out of scope beyond Dialog/GivePaycheck) | Medium |
| EditBar / ColorPicker | `Gui.EditBar.EditBar`, `GuiTop.AssetPicker.AssetPicker`, `ReplicatedStorage.EditBar.Paint` | `ColorPicker.New(GuiTop, {...})` (`EditBar:322`, `AssetPicker:125`) parented into GuiTop overlay | — | Medium |
| Menu gating data | `ReplicatedStorage.Enums:366` | `DisabledMenuElements = {"Catalog","Teleport","Upgrade","Emotions"}` — server-driven menu element enablement | consumed wherever Enums is required (447-hit Library pattern) | Medium |

Notes: `GuiTop` (42 substring hits) is the overlay ScreenGui that popup
scripts parent transient UI into (`frame.Parent = PlayerGui:WaitForChild
("GuiTop")`, `_v6FiRE_Additions.LockedGate.KeyColorPicker:225`); `MainGui`
is the persistent base. The semantic GUI query
`"gui menu dialog hud button paycheck cash out job"` had ChooseJob as top
hit (score 39.5; matched terms gui/menu/dialog/hud/button/out/job, hit at
:14) — a different run from the 47.8 job-select query in the table above.
Useful, but it surfaced the StarterGui/PlayerGui duplicates as separate
hits, doubling every GUI result.

## 4. Seed-trap verdicts

Both traps originate in the **RobloxScripts** sibling project (a joined-chunk
exploit script built by concatenation), per hivemind memories
`mem-e4ce67c4ac072366` and `mem-662409740798c3f3` (fetched this slice). The
brief was to verify them against **Pizza corpus** evidence. The two scopes
must not be conflated.

### Trap 1 — chunk-local UI / `native_panel` helpers — **REFUTED in Pizza corpus** (High); CONFIRMED only in project scope (mem evidence)

Claim: `header.lua:105` forward-declares chunk-local `local UI`;
`native_panel.lua:9` defines its table with helpers
`fmt`/`worldSnapshot`/`buildFallbackUi`/`teleport`/`saveToken`; that local
table is NOT the global `UI`/`Core.Menu.surface`, so the correct bridge is
merge-helpers + rebind from `Core.Menu.mount`.

Corpus evidence (substring mode, placeId 192800; each full scan:
`scannedBytes 4694347`, `scanTruncated false`):

| Query | totalHits |
| --- | --- |
| `native_panel` | 0 |
| `nativePanel` | 0 |
| `buildFallbackUi` | 0 |
| `FallbackUi` | 0 |
| `worldSnapshot` | 0 |
| `saveToken` | 0 |
| `_waitForChild` | 0 |
| `Menu.mount` | 0 |
| `Core.Menu` | 0 |
| `installSurface` | 0 |
| `getgenv` | 0 |

There is no `Core.Menu.mount` surface, no fallback-UI builder, and no
chunk-local UI table anywhere in the 981-file Pizza corpus. Pizza UI
sharing is GuiManager + UIEvents (§3), discovered by instance path. Applying
the merge-helpers+rebind bridge to Pizza game scripts would be a category
error; it remains the correct fix **inside the RobloxScripts joined chunk**
per `mem-e4ce67c4ac072366` (merge local fields into surface fill-nil /
copy-all-if-fallback, then `UI = surface`; naive rebind orphans
`native_panel` helpers). That project-scope half is **not corpus-verifiable
here** — `header.lua`/`native_panel.lua`/`ui/menu.lua` do not exist in this
worktree or the Pizza corpus. Confidence: **High (≈0.9)** for corpus
absence (11 spellings, full scans; residual risk = per-file harvest
prefix-truncation, bootstrap §8, which is unquantified per file).

### Trap 2 — joined-first shared modules vs later `local UI` — **REFUTED in Pizza corpus (architecture avoids it)** (High); CONFIRMED only in project scope (mem evidence)

Claim: shared modules are joined before project modules, so a shared engine
cannot see a project-local `local UI` declared later; fix by rawsetting the
global `UI` in the chunk env + `Core.Menu.surface` and filling in place
(`mem-662409740798c3f3`).

Corpus evidence: Pizza has **no joins at all** — 981 individual script
files, each its own chunk (§2). Lookup is by instance path at runtime
(`PlayerGui:WaitForChild("GuiManager")`, `require(script.Child)`), so a
"later local" ordering hazard cannot arise: nothing depends on chunk-local
name visibility across files. Exact-phrase check: substring `local UI =`
→ **1 hit**, and it is the case-insensitive match `local ui = nil` in
`game.ReplicatedStorage.UIParticleEmitter:139` — a nil-initialised local,
not a forward-declared UI surface. The broader `local UI` query returns 137
hits, all `local UIEvents`/`uiEvents`/`UIListLayout` substring noise.
`getgenv` → 0 hits (§4.1 table): no environment-rawset sharing mechanism
exists in the game corpus either.

The joined-first ordering trap is an artifact of the RobloxScripts build
(concatenated shared+project modules in one chunk; cf. manifest audit
`mem-8eec1d0f52e5dbca`), confirmed there by mem evidence only. Pizza's
analogous structural risk is different: **StarterGui→PlayerGui clone drift**
(two physical copies per GUI script, §2) and per-player `[nil-parented]`
clones inflating/masking search results. Confidence: **High** for the
corpus side.

## 5. Unknowns

- Why `reference_graph{action:"script"}` returns `calls:[]` for
  `MainModule` even at `limit:1000` (its requires resolve at 1000 —
  `Debug`/`Enums`/`_AssetInfoTypes`/`Library` — but no calls; plausibly all
  `loaded*`/child-script sites), and `calls:[]; requires:[]` for `LocalMain`
  at both caps (default and `limit:1000`; re-queried at `limit:1000`:
  `{"ok":true,"calls":[],"requires":[]}`).
  ok:true with empty lists and no "beyond cap" caveat — indistinguishable
  from "genuinely no edges" without reading `queryScript` internals. (Low)
- Cap load order: `loadCorpusScripts` takes the first N entries of
  `corpus.list(placeId)` (`src/tools.ts:1874-1877`); which 500 of 981 load
  by default (alphabetical? harvest order?) is not stated in results.
  `scripts:982` at `limit:1000` vs bootstrap's 981 files — off-by-one
  source (index entry?) unresolved. (Low)
- `Library:Load(name)` string→module resolution and `loaded:SendData`
  channel→remote mapping live inside the `Library` module; not traced this
  slice. The 152 excluded local-callee sites hide this layer from the
  graph. (Medium)
- `GivePaycheck` graph count = 1 while the Paycheck script exists in two
  corpus copies: dedupe and/or cap artifact — unresolved. (Low)
- Dialog schema join: graph reports `schemaArgTypes:["string","table"]`
  against observed `expr` arg types on both directions; learned-schema
  confidence for Dialog is unstated in the payload. (Low)
- Harvest prefix-truncation scope (bootstrap §8) bounds all zero-hit
  verdicts in §4 for the largest files. (Medium)

## MCP Interview

### Bugs

- **`reference_graph` default load cap is silent and halves the graph.**
  Repro: `summary{placeId:192800}` → `scripts:500` with no loaded-vs-corpus
  caveat; same call with `limit:1000` → `scripts:982, remoteCalls:593,
  requires:1559`. Root cause in this worktree: default cap 500 in
  `loadCorpusScripts` (`src/tools.ts:1874`), passed `Math.max(limit,500)`
  (`src/tools.ts:5892`). Expected: summary echoes
  `{loadedScripts, corpusScripts, truncated:true}` or loads all ≤ some
  large bound by default. Actual: 500 reads as a total (bootstrap §8 flagged
  the same symptom without the mechanism). Cost this slice: two wasted
  `script` queries (MainModule/LocalMain empty at default) before the cap
  was suspected.
- **`limit` does double duty in `reference_graph`.** It both raises the
  corpus load cap (`Math.max(limit,500)`) and slices result lists
  (`appliedLimit`, `src/tools.ts:5932`). Repro: `remote{name:"Clicked",
  limit:5}` returned `count:5` — indistinguishable from "5 total callers"
  (full-load summary says Clicked has 50). Expected: separate
  `loadLimit`/`limit`, and `count` = total-before-slice plus
  `returnedCount`. Actual: count lies by omission under any limit.
  `scripts_search_corpus` gets this right (totalHits/truncated/effectiveLimit
  always present) — the two tools disagree on the convention.
- **`script` action empties are ambiguous.** `script{path:MainModule}` at
  default → `ok:true, calls:[], requires:[]`; at `limit:1000` requires
  appear but calls stay `[]`. No field distinguishes "path not loaded
  (cap)" from "loaded, no edges" from "path not in corpus". Expected: a
  `loaded:true|false` + `inCorpus` echo, mirroring search's typed honesty.
- **Substring search is case-insensitive but not word-bounded.**
  `local UI =` matched `local ui = nil` (`UIParticleEmitter:139`);
  `local UI` returned 137 hits of `UIEvents`/`UIListLayout` noise. For
  exact-symbol RE (the brief's prescribed method) this forces manual
  filtering of every hit list. Expected: `mode:"substring"` with optional
  `caseSensitive`/`wordBoundary` flags, or a distinct exact-token mode.
- **No corpus-source outline on the stale surface.** `script_outline`
  exists server-side but is in the disabled-63 list (needs a live-client
  scan); the 140-tool catalog has no way to ask "outline this corpus
  file". Reconstructing entry points/outlines cost ~6 search calls this
  slice. (See Missing.)

### Inconsistencies

- Three graph totals for one corpus across tools: profile 956 scripts
  (bootstrap §6), corpus files 981, graph `scripts:982` at full load.
  None of the payloads reconciles the others.
- `reference_graph` caveats name the per-remote caller cap and the
  local-callee exclusion, but not the 500-script load cap — the largest
  truncation is the only silent one.
- Search truncation is exemplary (`totalHits, truncated, limitClamped,
  scannedBytes, scanTruncated` on every mode) while graph truncation is
  partial (see Bugs) — same server, two honesty standards.
- `ChangeFace` calls=50 at both caps equals the per-remote caller cap
  (`MAX_CALLS_PER_SCRIPT=500` is per-script, `src/analyze/referenceGraph.ts:153`;
  the 50-cap is unlabelled in payloads beyond "truncatedRemotes").

### Missing

- **Corpus outline/read tool**: `script_outline` gated on live scan cannot
  serve harvested sources. A server-side `corpus_outline{placeId,path}`
  (top-level locals, requires, remote call sites) would replace the
  multi-query reconstruction used here for MainModule/GuiManager/Paycheck.
- **Graph load transparency**: `loadedScripts/corpusScripts` echo and a
  `loadLimit` distinct from result `limit` (§ Bugs).
- **Path-filtered corpus search**: every query scans all 981 files
  (4.69 MB scanned per call — fine here, but `PlayerGui` 897-hit lists are
  dominated by `[nil-parented]` clones). A `pathPrefix` filter
  (`game.StarterGui.*` vs PlayerGui clones) would cut noise and let slices
  dedupe clones explicitly.
- **`Library:Load` resolution in graph**: 447 `local loaded` sites and 152
  excluded callee calls are invisible to remote rankings; a graph pass
  resolving `Library:Load("X")` bindings would surface the game's primary
  module layer. (WorkTool's `loaded:SendData` is the visible symptom.)

### Wishlist

- `reference_graph` summary always carries load counts + cap caveat when
  `loadedScripts < corpusScripts`.
- `scripts_search_corpus` gains `caseSensitive:true` and `pathPrefix`
  options; defaults unchanged.
- `count` fields everywhere mean total-before-limit, with `returnedCount`
  added (search already models this via totalHits).
- Deduped-clone view: search/graph option to collapse StarterGui/PlayerGui
  twin copies and `[nil-parented]` per-player clones to one representative.

### Proposed tools

- `corpus_outline{placeId, path}` — server-side, always listed. Behaviour:
  reuses the source analyzer over the stored source: top-level locals,
  require edges (with targetKind), remote call sites, first/last lines.
  Owning file: `src/tools.ts` over `src/multi/corpus.ts` +
  `src/analyze/sourceAnalyzer.ts`. Gate: none (no client).
- `reference_graph` extension (no new tool): `loadLimit?` arg + summary
  fields `loadedScripts`, `corpusScripts`, caveat when capped. Owning
  code: `src/tools.ts:5892` handler + `loadCorpusScripts` (`src/tools.ts:1865`).

### Context economy

- Batching paid off: parallel `Promise.allSettled` across 6-8 queries per
  execute call, with in-script compaction (hits sliced to 12-25, snippets
  capped ~160 chars) typical payload ~2-4 KB per query vs raw hit lists
  that would have run tens of KB (`PlayerGui` alone: 897 hits).
- Costs observed: `local UI` (137 hits) and `PlayerGui` (897) mostly noise
  from case-insensitive substring matching; semantic hits duplicate
  StarterGui+PlayerGui twins, doubling GUI lists. `truncated:true` +
  totalHits let callers stop early — that part worked well.
- `reference_graph requires` no-path returns edges in corpus order starting
  with `[nil-parented]` Animate clones — the least interesting slice of the
  graph first. A `target`-filtered or aggregated (by target) shape would
  cost far less context for architecture questions.

### Worked well

- Typed, explicit truncation on `scripts_search_corpus` in all three modes
  (substring/semantic/constants): zero-hit trap verdicts in §4 are only
  defensible because `scannedBytes`/`scanTruncated` ride along every hit.
- Semantic mode found the right GUI/entry files with exact lines on first
  try (ChooseJob top hit 47.8 under query
  `"choose job select role cashier cook delivery join department"`
  (matched choose/job/cashier/cook/delivery/join), and separately top hit
  39.5 under query `"gui menu dialog hud button paycheck cash out job"`
  (matched gui/menu/dialog/hud/button/out/job); Paycheck cash-out per
  bootstrap §6 reproduced: `GuiTop.Paycheck.Paycheck:26`).
- `reference_graph` remote queries returned call-site-level evidence
  (script, line, method, callee, argCount/argTypes) that tied GUI surfaces
  to remotes in one call each (Dialog, GivePaycheck).
- Honest `no_corpus`/empty semantics held: no fabricated edges anywhere;
  the failures above are silence about caps, not invention.
- The cap experiment (`limit:1000`) was one call and fully quantified the
  default-cap loss — had the summary surfaced load counts, zero
  experimentation would have been needed.
