# Frost cross-check (slice 06) — read-only refresh of decompiles/remotes vs our corpus

Cell `roblox-mcp--5xvyr-mxxc6bwa6ag` · Epic `roblox-mcp--5xvyr-mxxc6btdvci` ·
Worker BrightForest (`subq-savant-1.4-free`, 4,194,304 ctx) · Coordinator WiseWolf ·
Session date 2026-12-21 (read-only; no chapter of this slice mutated the game)

Scope actually executed: Frost `tools.frost.*` reads only — `list_clients`,
`get_game_info`, `get_game_notes`, `frost_status`, `list_game_scripts`,
`list_remotes`, `search_scripts`, `decompile_script` (including a
review-requested read-only re-read of `Dragger`/`Debug`/`Library` only to
recover Frost line numbers), `get_script_env`,
`remote_spy{action:"read"}` (refused, spy not running), one `screenshot`.
**No** `execute_script`, **no** loader refresh, **no** remote firing, **no**
teleport/hop, **no** new spy session. Our side: `scripts_search_corpus`,
`reference_graph`, `game_brief`, `game_profile`, `dead_remotes`,
`tool_search` through the harness MCP (the stale Lab#3 server that owns the
corpus, per 00-bootstrap §4/§6).

Sample selection note: of the sibling slices, `00-bootstrap.md` and
`03-remotes-economy.md` are present in this worktree (`03` is read and cited in
D13; `01/02/04` were not available), so the sample is corpus-informed:
bootstrap size hints (`LocalMain`, `MainModule`, `ClothingIDs`), graph-top
remotes (`ChangeFace` → `Animate`, `GivePaycheck` → `Paycheck`), central entry
points (`Library`, `Debug`), plus the `Dragger` subtree and one `MainModule`
child.

---

## 0. TL;DR

- **Identity:** same place and same build (`placeId 192800`, `universe 47545`,
  `place_version 4755`), but a **different account, server job and process id**
  than 00-bootstrap §2. The current account equals the post-ban account that
  00-bootstrap §6 already recorded as a caveat. Cross-check is valid for
  script content because `place_version` is unchanged; it is not a same-server
  comparison.
- **9 sampled items:** **5 exact agreements down to line numbers** (D3 `Animate`,
  D4 `Paycheck`, D5 `Dragger` root, D6 `Library`, D7 `Debug`), 2 path+anchor
  agreements with an unexplained decompile-vs-source size delta (D8, D9),
  1 dual-sided stale/differently-decompiled item (D10 `LocalMain`), 1
  weak/non-discriminating agreement (D11), plus inventory-level
  non-comparability and the `03`-corroborated remote-universe caveats (D12–D15).
- **Inventory totals are not comparable** (live instances vs accumulated
  corpus over a 17-minute harvest) and Frost silently truncates listings at
  **401 items** (`found 1675` remotes, `401` delivered).
- Frost is strictly better for live instance truth, remote classes/listeners and
  environment introspection; our MCP is strictly better for a persistent,
  queryable corpus, place profile and cross-script static graph.

---

## 1. Identity re-establishment (current client vs 00-bootstrap §2/§6)

| Field | 00-bootstrap §2 (pre-ban) | 00-bootstrap §6 (post-ban caveat) | This slice (2026-12-21 ~18:5xZ) | Verdict |
| --- | --- | --- | --- | --- |
| Frost client pid | `31004` | same pid | **`7120`** (`list_clients`: attached) | CHANGED (client restarted) |
| Account / userId | `asdasfdgfh44` / `12244392523` | `asdfdgfgdfh` / `12258294160` | **`asdfdgfgdfh` / `12258294160`** | matches post-ban caveat |
| Server job | `3bd28111-b59e-4647-a816-a9bcd3974bdc` | `1f3973d1-82e5-4225-bdc2-bee592b9b767` | **`fd00f3e7-1831-4ed4-a2b8-f48c0e01b819`** | CHANGED again (new server) |
| Place / universe | `192800` / `47545` | same | **`192800` / `47545`** | SAME |
| Place version | `4755` | (not restated) | **`4755`** | SAME build |
| Player count | 1 / max 12 | 7 | **9 / max 12**, team `On Break`, `seconds_in_game 255` | expected churn |
| Executor / Roblox | Frost `3.8.10`, Roblox `0.751.0` | — | Frost `3.8.10`, Roblox `0.751.0`, `version-c1f9d027352b4852` | SAME |

**Identity verdict:** SAME PLACE, SAME PLACE VERSION, DIFFERENT SERVER JOB,
DIFFERENT ACCOUNT, DIFFERENT PROCESS. Paths containing the player name differ
from our corpus by account (`asdfdgfgdfh` now vs `asdasfdgfh44` in the corpus);
path suffixes agree structurally (`Backpack`, `PlayerGui`, `PlayerScripts`).

Notes on the log tail returned by `frost_status` (recorded, no attribution
claim): it still lists historical `Server Kick Message: BAC | Kicked for
exploiting!` and `Banned for 99999 days …` entries with
`{"moderatorType":"creator","durationSeconds":"8639913650","endTimestamp":"2300-10-05T16:53:44Z"}`.
The current client is in-game (9 players, 255 s) and the entries are the
persisted log, not this session's state. 00-bootstrap §2/§6 already records the
user's statement that the earlier ban was unrelated/external.

`get_game_notes{place_id:192800}` returned the same two persisted notes as
00-bootstrap §2 (2026-12-12 PizzaFarmV2 cash-out/supplier; 2026-12-18 loader
delivery + `HttpGet` size stall) → notes storage AGREES across sessions.

---

## 2. Refreshed inventories (summary)

### Frost side (live client, this session)

- `list_game_scripts{limit:1000}` → **401 entries delivered** (path+class only,
  no size field). Breakdown of the delivered page: `Players.asdfdgfgdfh` 253,
  `ReplicatedStorage.Dragger` 75, other players `Zigzags2001` 11, `Azvruz` 9,
  `Assassinated1003` 7, `Timmy_WCKD` 4, `WaggyStars38` 4, `zazmirk` 3,
  `appeltaartjeslagroom` 2, `ReplicatedStorage.EditBar` 6, and ~1 each for
  `DialogTrees`, `ClothingIDs`, `Debug`, `Defaults`, `CustomerDialog`, …
- Targeted counts over the **full** set (queries filter before delivery):
  `StarterGui` **116**, `PlayerGui` **113**, `(not in the game)` **122**,
  `MainModule` subtree **239**, `Library`-subtree **106**, `Dragger` **75**,
  `Animate` **20**, `Paycheck` **4**, `LocalMain` **5**, `ClothingIDs` **2**,
  `Debug` **2**.
- `list_remotes{limit:1000}` → `found 1675`, **401 delivered**; classes in
  the delivered page: `RemoteEvent` 389, `RemoteFunction` 11, 1 unclassified
  entry. The delivered page is tree-order biased (first player's backpack):
  30 distinct names, dominated by `Detector` ×273, `StartConfig` ×35,
  `StartConfig[2]` ×35, `Clicked` ×12.
- Targeted remote lookups: `workspace.Main.ChangeFace` (listeners 0),
  `workspace.Main.GivePaycheck` (listeners **1**), `Workspace.TutorialService.PlayerAction`,
  `Workspace.Animation.AnimationStarted/Stopped`, `Workspace.PetService.Petting`;
  `Dialog` matches 4 instances (`DialogueEvents.DialogueRemote`, `Workspace.Dialog`,
  `Workspace.MessageService.Dialog`, `…DialogButtonPressed`); `CashOut` → 0
  (consistent with the notes: CashOut is a GUI button, not a remote).
- `remote_spy{action:"read"}` → error verbatim:
  `"the spy isn't running: call remote_spy with action start"` → **no persisted
  spy state exists**; nothing to read without starting a session (forbidden in
  this slice, and no session was started).
- One read-only `screenshot` (window 1936×1048 shown at 1280×693): the client is
  genuinely in the Pizza Place restaurant (`Be Cashier` prompt, `Choose` button,
  team board, cash/pizza HUD), with a **third-party job-automation panel**
  overlayed ("Jobs: all off", "Start all jobs", "Stop all jobs", tabs
  Home/Farm/Teleport/Stats/Settings) — i.e. executor-side scripts (the
  PizzaFarmV2-style tooling from the 2026-12-12 notes) are injected in this
  client. That is a confound for live inventory counts (extra instances), not a
  game-content discrepancy.

### Our side (corpus/profile, server-side)

- `game_brief{192800}`: **956 scripts, 116 remotes, 74 URLs, 15,394 constants**;
  most-called remote `ChangeFace` (50), top entry point
  `game.ReplicatedStorage:WaitForChild("Library")` (182 inbound).
- Every `scripts_search_corpus` call scans **4,694,347 B** (the whole corpus;
  there is no path filter) and the corpus index on disk now holds
  **982 `.lua` files / 4,694,347 B** (verified read-only by recursive file
  count/sum, matching every `scannedBytes` from this session).
  00-bootstrap §6 counted **981 source files / 4,692,827 B** — an earlier
  snapshot: **+1 file, +1,520 B** since then. Profile-vs-corpus delta is
  therefore **982 − 956 = 26 files** (not 25).
- `reference_graph{summary}`: **scripts 500** (the known cap; corpus holds 982),
  remoteCalls 433, distinctRemotes **87**, requires 1,026, truncatedRemotes
  `["ChangeFace"]`, caveat about 98 local-variable callee sites excluded.
- `dead_remotes{192800}`: `summary {total:116, dead:112, referenced:4,
  seenInTraffic:0, trafficChecked:true}`, caveats `[]`.
- Profile remote classes (00-bootstrap §6): RemoteEvent 7, RemoteFunction 4,
  BindableEvent 3, **unknown 102**.

### Why the totals are not directly comparable

Frost lists **live instances** (per-player clones duplicated per player now:
9 players), while our profile counts **956 distinct scripts accumulated over a
17-minute harvest** across every player that joined during it, plus
`StarterGui` template/`PlayerGui` clone pairs. Churn evidence: `ChangeFace`
call-site search in our corpus returns **21 distinct `Animate` instances for 21
distinct players** (`AafIsProGamer`, `Abangraffi8`, `Avgh258`, `Benja2000_2`,
`DinoLily36`, `Dooddleeeee`, `Faculi57`, `JohnPaul_Alberto`, …), while Frost
sees **20 `Animate` entries for the 9 players currently present**. Similarly
Frost's **122** `(not in the game)` scripts match 00-bootstrap's "~120
`[nil-parented]` per-player character scripts" in scale and category.

---

## 3. Discrepancy register

Legend: verdict ∈ {AGREE, SIZE-DELTA, STALE/DIFFERENTLY-DECOMPILED, EXPLAINED,
WEAK AGREE, NON-COMPARABLE, CHANGED}. "Slice" = the sibling doc that owns the topic
(01 services/instance map, 02 scripts/modules/UI, 03 remotes/economy,
04 jobs/cooking/delivery/data-save), based on the epic's cell titles.

| # | Item | Frost says | Ours says | Verdict / confidence | Slice |
| --- | --- | --- | --- | --- | --- |
| D1 | Place identity | `place_id 192800`, `universe_id 47545`, `place_version 4755`, name `🍕Work at a Pizza Place` | place 192800, universe 47545, place_version 4755 (00-bootstrap §2) | **AGREE** (high) | 01 |
| D2 | Client/job/account | pid 7120, job `fd00f3e7-…`, account `asdfdgfgdfh` | bootstrap: pid 31004, job `3bd28111-…`, account `asdasfdgfh44` | **CHANGED** as expected (high); same place/build | 01 |
| D3 | `ChangeFace` call sites in `Animate` | `search_scripts{query:"ChangeFace", path_filter:"Animate"}` → lines **[270, 334, 345]** for every player Animate (e.g. `Workspace.asdfdgfgdfh.Animate`, `Workspace.WaggyStars38.Animate`) | `reference_graph{action:"remote", name:"ChangeFace"}` → `Animate` lines **270, 334, 345** (e.g. `AafIsProGamer[nil-parented].Animate`) | **AGREE exact** (high) | 03/02 |
| D4 | `GivePaycheck` in `Paycheck` | `search_scripts` → `Players.asdfdgfgdfh.PlayerGui.GuiTop.Paycheck.Paycheck` lines **[256, 278, 279]** and the `StarterGui` twin at the same lines | `scripts_search_corpus` → `game.Players.asdasfdgfh44.PlayerGui.GuiTop.Paycheck.Paycheck:256,278,279` + `game.StarterGui.GuiTop.Paycheck.Paycheck` same lines | **AGREE exact** (high) | 03/04 |
| D5 | `Dragger` root | 75 `Dragger` module instances; decompile re-read line numbers: `Dragger.__index = Dragger` **:4**, `local DragHelper = require(script.DraggerFramework.Utility.DragHelper)` **:6**, `function Dragger.new(p: number?, ignoreCharacters: boolean)` **:8** | corpus hits at `game.ReplicatedStorage.Dragger:4`, `:6`, `:8`; corpus holds exactly **75** `game.ReplicatedStorage.Dragger*` files on disk (read-only count) | **AGREE exact** for the root (high); **subtree count AGREE 75 vs 75** (medium-high: path naming differs, content not compared; our search tool cannot enumerate corpus paths, only the filesystem can) | 02 |
| D6 | `Library` (top entry point) | decompile re-read (uncapped): `local isServer = RunService:IsServer()` **:6**, `local library = game.ServerScriptService:FindFirstChild("Library")` **:9** | corpus `game.ReplicatedStorage.Library:6` and `:9` → same lines | **AGREE exact** (high) | 02 |
| D7 | `Debug` module | decompile re-read line numbers: `local Enums = require(...)` **:3**, `local loaded = Library:Load("DebugBase")` **:6** | corpus `game.ReplicatedStorage.Debug:6` → `local loaded = Library:Load("DebugBase")` | **AGREE exact** (high) | 02 |
| D8 | `MainModule` | 49,813 decompiled chars / 1,896 lines (uncapped, `max_chars 200000`); anchors `require(game.ReplicatedStorage._AssetInfoTypes)` etc. | corpus file `game.ReplicatedStorage.MainModule` 187,949 B (00-bootstrap §6); anchor found at `MainModule:7` | **SIZE-DELTA** (medium): same file/content anchor, decompiled text 3.8× smaller than source bytes — plausible decompiler normalization (comments/whitespace) but not proven | 02 |
| D9 | `ClothingIDs` | 50,017 decompiled chars / 1,064 lines; anchor `local ClothingIDs = {` | corpus `game.ReplicatedStorage.ClothingIDs:7` → `local ClothingIDs = {`; file 114,144 B | **SIZE-DELTA** (medium), same reason as D8 (2.3×) | 02 |
| D10 | `LocalMain` | decompile **fails**: `HTTP 400 … control-flow structuring failed: residual goto/label would be invalid Luau`; `search_scripts` → `{"decompile_failed":2,"matches":[],"scripts_searched":3}`; `get_script_env` **works** and lists functions, e.g. `AttachItem …:128`, `BannerMessage …:588`, `ChildRemoved …:1562`, `ConnectRatTeleporter …:2494` | corpus path `game.Players.asdasfdgfh44.PlayerScripts.LocalMain` exists (188,818 B per bootstrap) **but** its content is largely a bytecode listing: 4,924+ lines matching `LOP_` (truncated), `function AttachItem` → 0 hits (only `"AttachItem"` inside listings at :1686, :3847), `ConnectRatTeleporter` → 0 hits | **STALE/DIFFERENTLY-DECOMPILED on both sides** (high on content evidence; medium on "stale" vs merely differently decompiled): neither track yields clean source for this script | 02 |
| D11 | `MainModule.Decoration.Aquarium.FishAnimation` | decompiles (41 lines) | anchor `local value = script:WaitForChild("ObjectPointer").Value` → 42 hits across `MainModule.Customization.*` etc. | **WEAK AGREE** (low): the anchor is boilerplate; only proves the `MainModule` subtree exists in both | 02 |
| D12 | Remote inventory | 1,675 live remote instances (classes resolved: RemoteEvent/RemoteFunction), listeners per instance, full instance paths incl. nil-parented | profile 116 **names** (RemoteEvent 7, RemoteFunction 4, BindableEvent 3, **unknown 102**); `dead_remotes` says 4 referenced; graph says 87 distinct called | **NON-COMPARABLE** counts; **Frost strictly better** at class resolution (ours: 102/116 unknown). Ours is the only side with offline dedup by name | 03 |
| D13 | `dead_remotes` vs `reference_graph` | (n/a) | `dead_remotes`: 116 total, **112 dead, 4 referenced** (per `03` §2.5/§7 the 4 are `Petting`, `Remote`, `RemoteEvent`, `ResponseRemote`, escaping by bare-name overlap); `reference_graph`: **87 distinct remotes**, 433 calls, **98 local-callee dispatcher sites excluded** | **EXPLAINED, not a counting bug** (high, corroborated by current `03-remotes-economy.md` §1/§2.1/§7 plus `src/tools.ts:6040-6043`): `dead_remotes` classifies only the profile's 116 strings against callee-segment names, while the graph drops `loadedN:FireServer/InvokeServer("Name")` dispatcher calls (98 sites) — which is why 57 confirmed economy names read "dead". `seenInTraffic: 0` is **informational, not a matching bug**: shadow paths are normalized to their last segment and none of the 3 shadow remotes is in the profile inventory. **Still unresolved despite 03:** no merged remote catalogue exists; the profile misses direct-instance remotes entirely (Frost confirms `workspace.Main.ChangeFace` and `workspace.Main.GivePaycheck` exist) and the graph undercounts without the dispatcher sites, so 116 / 87 / 3 cannot be reconciled to one set with current tools | 03 |
| D14 | Nil-parented scripts | 122 entries named `(not in the game).<player>.<script>` | bootstrap "~120 `[nil-parented]` per-player character scripts" | **AGREE in scale/category** (medium-high); naming differs only | 02 |
| D15 | Script totals | Counts by provenance: **delivered 401-page breakdown** (unfiltered `list_game_scripts`) gives `Players.asdfdgfgdfh` **253** (a minimum, page-truncated); **targeted filtered queries over the full set** give `(not in the game)` **122**, `Dragger` **75**, `StarterGui` **116**. The four buckets are disjoint by path root (`game.Players.<me>.*`, `(not in the game).*`, `game.ReplicatedStorage.Dragger.*`, `game.StarterGui.*`), so the full set is **≥ 566** (valid lower bound; each targeted count is exact only if that query itself is not capped, none was) | 956 profile / 982 corpus files | **NON-COMPARABLE** (high): live snapshot vs accumulated harvest; both sides capped. `place_version` is still 4755 on both sides, so the difference is churn/caps, not a build change | 02 |

Explicit place/job mismatch section (required): the bootstrap job
`3bd28111-…` and pid `31004` do **not** exist any more; the current job
`fd00f3e7-…`/pid `7120` is a different server instance under the post-ban
account `asdfdgfgdfh`. Place id, universe and place version match exactly, so
per-script content comparisons remain valid; anything server-instance-specific
(dynamic clones, per-player scripts, player list) must not be diffed across
these snapshots.

---

## 4. Where Frost is strictly better / worse for RE

**Frost strictly better**

- Live instance truth with full paths, classes and listener counts
  (`list_remotes` shows `RemoteFunction`/`RemoteEvent` correctly and
  `listeners` per remote; our profile has 102/116 remote classes unknown and no
  listener data without hooks).
- Nil-parented visibility: `(not in the game).<player>.Animate` names what our
  corpus stores as `[nil-parented]`.
- Environment introspection when decompile fails: `get_script_env` listed
  `LocalMain` functions with their **debug line numbers** even though both
  decompile and search are dead on that script.
- Honest failure accounting in search: `{"decompile_failed":2, …}` instead of a
  silent empty result (our `reference_graph` returns `requires: []` for a module
  that visibly has three `require` lines).
- Query filters (`query`, `path_filter`, `remote`) apply to the full set before
  the 401-item page cap.
- Decompile speed (~0.1 s per script) and line numbers that match the original
  source's debug lines (D3–D7 prove this; D5–D7 lines from the review-requested
  read-only decompile re-read).

**Frost strictly worse**

- Silent listing cap: `list_remotes{limit:1000}` → `found 1675`, 401 delivered;
  `list_game_scripts` has no `found`/`truncated` field at all (the cap is only
  provable by summing disjoint filtered queries: 253+122+75+116 = 566 > 401).
- `decompile_script` hard-fails on `LocalMain` (HTTP 400 control-flow), and
  `search_scripts` cannot search what it cannot decompile.
- No sizes, no bytecode, no requires in listings (`list_game_scripts` returns
  only `class`+`path`).
- No persistent place profile, no cross-script static graph (requires/callers),
  no placeId-scoped offline corpus search; `remote_spy` has no persisted state
  (`the spy isn't running`), and no cross-track client correlation id.
- `remote_spy{action:"read"}` erroring instead of returning an empty record is
  a small ergonomics defect.

**Our MCP strictly better**

- Persistent corpus + place profile + reference graph + `game_brief` history
  trend; typed `no_corpus` instead of fabrication; offline search by content
  across all 982 files with exact line numbers.

---

## MCP Interview

### Bugs (our MCP)

- **Tool-schema freeze in the harness.** `tool_search{query:"scripts_search_corpus"}`
  in this session reports `totalRegistered: 140`, while this worktree registers
  177 and the Code Mode `roblox` catalog exposes only 77 tools. Repro: start a
  session with the stale Lab#3 MCP config → `search({namespace:"roblox"})` →
  77 items. Expected: one registered set. Actual: 77 / 140 / 177 depending on
  the surface. Owning surface: harness Code Mode shim + dynamic listing;
  repo-side enabler `src/tools.ts`/`executor_tools_status`.
- **`reference_graph` silently caps scripts at 500 and under-extracts requires.**
  `{action:"summary"}` → `scripts: 500` (corpus 982) with no cap caveat; and
  `{action:"script", path:"game.ReplicatedStorage.MainModule"}` → `requires: []`
  although the decompiled source has three `require(...)` lines (two via
  `:WaitForChild`). Owning code: graph builder (`src/tools.ts` `reference_graph`,
  `src/multi/`).
- **`dead_remotes` and `reference_graph` describe different remote universes.**
  `dead_remotes` reports 116 profile strings / 112 dead / 4 referenced;
  `reference_graph` finds 87 distinct callee names with 433 calls while
  excluding 98 local-callee dispatcher sites. Per `03` §1/§7 (and
  `src/tools.ts:6040-6043` for the shadow join) this is a universe mismatch,
  not a counting bug: the profile list and the graph callee list barely
  intersect, and the dispatcher exclusion makes 57 real economy remotes read
  "dead". The remaining gap is that no merged catalogue exists (D13), so
  neither number is the place's remote set; Frost confirms `ChangeFace` and
  `GivePaycheck` exist live and neither is in the profile inventory.
- **Remote class resolution.** 102 of 116 profile remotes have class
  `unknown`; Frost resolves every live instance. The harvest's remote ingestion
  is losing classes.
- **`scripts_search_corpus` has no path scoping and returns lines, not files.**
  Every call scans 4,694,347 B; discovering which 21 `Animate` instances exist
  required repeated content queries because there is no way to list corpus
  paths or read one corpus file. Owning code: corpus search (`src/multi/`).

### Inconsistencies (our MCP)

- Three tool counts at once: 77 (Code Mode catalog), 140 (server), 177 (source).
- Profile says 956 scripts, corpus index has **982** files (**26**-file delta
  unexplained; bootstrap's earlier 981 is one file behind).
- `dead_remotes` "referenced 4" vs graph "87 distinct remotes" — reconciled in
  D13 (`03` §1/§7: different universes + 98 excluded dispatcher sites); no
  merged catalogue exists.
- `reference_graph` reports the per-remote cap caveat for `ChangeFace` but not
  the script-count cap.
- `game_profile{action:"get"}` only exposes counts + 10 `topRemotes`; there is
  no way to retrieve the full 116-remote / 956-script inventory offline.

### Missing (our MCP)

- **Corpus path enumeration / per-script read** (`corpus_list`, `corpus_read`).
  Workaround: repeated substring searches; cost ~6 queries to recover one
  Animate set.
- **Remote inventory from the profile** (names + classes + call counts in one
  call). Workaround: `dead_remotes` + graph + Frost; still no complete list.
- **Cap caveats** on the graph (500 scripts) and harvest prefix truncation.
- **Harvest run record** (`harvest_status`): manifest/summary were lost with the
  cancelled client (00-bootstrap §6).
- **Cross-track correlation id** (bridge client ↔ pid).

### Wishlist

- `tools/list_changed` honored by the Code Mode catalog.
- Path-scoped corpus search and a corpus read.
- Typed cap metadata on every truncated result.

### Proposed tools

- `scripts_corpus_list{placeId, pathPrefix?}` — server-side, no client needed;
  lists corpus paths + sizes from the corpus index. Owning file: `src/tools.ts`
  over `src/multi/`.
- `scripts_corpus_read{placeId, path}` — server-side; returns one stored source
  (bounded `maxChars`). Owning file: same.
- `remote_inventory{placeId}` — server-side; full remote names/classes/call
  counts from the profile (replacing the 10-name `topRemotes` slice).
  Owning file: `src/tools.ts` over the profile store.
- `harvest_status{placeId}` (re-proposed from 00-bootstrap): persisted run
  record.

### Context economy

- `hive_cells{epic_id}` returned ~20 KB of cell JSON to learn four slice
  titles; a `fields` projection would have saved most of it.
- `frost_status` includes a ~2 KB recent-problems log full of repeated
  `Remote event invocation discarded event for ReplicatedStorage.Packages…
  URE/…` lines plus a heap warning; `get_script_env` returns the whole function
  map with no key filter; `scripts_search_corpus` always scans the full corpus.
- What worked: `dead_remotes` summary block (tiny), `reference_graph{action:"remote"}`
  (9.5 KB for 60 call sites, exact line numbers), and Frost
  `decompile_script{max_chars}` (a bounded head is enough to anchor a diff).

### Worked well

- Frost `search_scripts` line numbers matched our corpus line numbers exactly
  for `Animate` (`270/334/345`) and `Paycheck` (`256/278/279`) — a cheap,
  high-confidence cross-check.
- Frost `get_script_env` gave a usable function map for a script that neither
  side can decompile cleanly.
- `get_game_notes` persisted across sessions and carried the PizzaFarmV2
  cash-out/supplier facts at zero live cost.
- `scripts_search_corpus` exact-substring mode with `totalHits/scannedBytes` is
  precise and honest; `game_brief` is a one-call orientation.
- Frost decompiles are fast (~0.1 s) and `decompile_failed` accounting in
  `search_scripts` is honest.

### Frost-vs-ours (Frost-side defects and cross-track observations)

- Frost silent 401-item cap on both list tools (`found 1675` vs 401 delivered;
  no `truncated` flag for scripts) — worst Frost defect for inventory work.
- Frost `decompile_script` HTTP 400 on `LocalMain`; `search_scripts` then
  reports `decompile_failed: 2`; `get_script_env` still works.
- Frost `max_chars` is approximate: `max_chars: 800` returned 1,036 chars
  (header included); `max_chars: 200000` returned the true 49,813/50,017 chars
  uncapped, so full reads are possible.
- Frost `remote_spy{action:"read"}` errors instead of returning empty state.
- Ours: 140-tool schema freeze (vs 177 source), 500-script graph cap,
  102/116 unknown remote classes, remote-vocabulary split (D13),
  `requires: []` under-extraction, no corpus path listing.
- Net: Frost = live truth + environment; ours = durable corpus + static graph.
  Neither side alone is sufficient for RE; the sampled agreements (D3–D7)
  show the two decompilers agree line-for-line on normal scripts (D5–D7 line
  numbers from the logged read-only re-read).

---

## 5. Unknowns / limits

- The 401-item cap's exact mechanism (bridge payload size vs hard item cap) is
  not documented by Frost; only its effect is measured.
- The decompile-vs-source size ratios (D8/D9) are plausible decompiler
  normalization, not verified byte-for-byte (our corpus tool cannot return a
  whole file to hash).
- `LocalMain`'s corpus content is partly bytecode listing; whether the harvest
  stored a fallback listing or a mixed source is unverified (needs
  `scripts_corpus_read`, proposed above).
- Per-player churn makes any script-total comparison between a 17-minute
  harvest and a live snapshot meaningless; only per-script content diffs are
  meaningful.
- `place_version 4755` matched, but our corpus was harvested earlier; if the
  server rotates place versions per job (unlikely), content diffs could mix
  build changes with decompiler differences.
- No spy session was started (forbidden), so live remote traffic could not be
  cross-checked; listener counts are Frost's static connection counts at read
  time.
