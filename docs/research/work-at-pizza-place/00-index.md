# Work at a Pizza Place — game map & synthesis index (Epic 3)

Cell: `roblox-mcp--5xvyr-mxxc6bwmwnt` · Epic: `roblox-mcp--5xvyr-mxxc6btdvci` ·
Worker: GreenHawk (`muse-ember-1.1-free`) · Coordinator: WiseWolf

Synthesis only. No new live calls, no re-harvest, no sibling edits, no `src/`
edits were made for this slice. Every claim below is a roll-up of the sibling
slices in this directory; where a sibling labelled a claim INFERRED or
live-unverified, this index preserves that label. Slice 05 (active-probe)
does not exist — it is **PARKED** (see §6).

## How to use this index

1. Read this page for the consolidated map.
2. Follow the per-slice links in §2 for evidence, tables, and line citations.
3. For MCP/tooling follow-ups, use
   [`mcp-interview-backlog.md`](mcp-interview-backlog.md) — the deduped,
   ranked harvest of every sibling `## MCP Interview` section.
4. To refresh the research from scratch, follow §7. Do not re-run a harvest
   just to read this map: all read slices are corpus/profile-based.

## 1. Place, client, and job context

Identity (bootstrap-time, pre-ban; [`00-bootstrap.md`](00-bootstrap.md) §2):

| Field | Value |
| --- | --- |
| Game | 🍕Work at a Pizza Place |
| `placeId` | `192800` |
| `universe_id` / `gameId` | `47545` |
| `place_version` | `4755` (Frost Track B; unchanged in slice 06) |
| Bootstrap job | `3bd28111-b59e-4647-a816-a9bcd3974bdc` |
| Bootstrap account | `asdasfdgfh44` (user `12244392523`), team Delivery at harvest |
| Bootstrap client | Frost executor 3.8.10, Roblox `0.751.0`, bridge `127.0.0.1:8787`, protocol `14`; Track A `Frost#9451`, Track B pid `31004` |
| Players at bootstrap | 1 / 12 |

Datasets this epic rests on (all from the single bootstrap harvest in
`00-bootstrap.md` §6; the harvest response itself was lost to a client
cancellation, so the profile + corpus on disk are the durable record):

- Stored profile (schema 1, captured `2026-12-21T16:56:05.369Z`):
  **956 scripts, 116 remote-name strings** (RemoteEvent 7 / RemoteFunction 4 /
  BindableEvent 3 / unknown 102), 74 URLs, 15,394 constants.
- Corpus on the harness server's state dir (not this worktree): **981 source
  files / 4,692,827 B** at bootstrap, later recounted as **982 files /
  4,694,347 B** in slice 06 — the +1 file / +1,520 B delta is recorded, not
  explained away (slice 01 §3, slice 06 §2).
- The corpus lives under the *serving* server process's
  `<server-cwd>/.roblox-mcp/corpus` (Lab#3 checkout for the harness primary),
  not under this worktree; query it server-side via
  `scripts_search_corpus{placeId:192800}` (`00-bootstrap.md` §6–§7).

Post-bootstrap churn (do not expect bootstrap ids to recur):
`asdasfdgfh44` was permanently banned during the harvest window. Per the
user (confirmed to coordinator WiseWolf, recorded in `00-bootstrap.md` §2),
the ban was for an external/unrelated reason — not caused by the harvest,
the single loader refresh, or any script run in this epic. The Frost client
continued under a different account (`asdfdgfgdfh` / `12258294160`) in new
jobs with **no loader attached**; slice 06 found it again as pid `7120`, job
`fd00f3e7-1831-4ed4-a2b8-f48c0e01b819`, 9/12 players, team On Break — same
place and same `place_version 4755`, different account/job/process
([`06-frost-cross-check.md`](06-frost-cross-check.md) §1, D1–D2). Content
comparisons across tracks stay valid (same build); server-instance state
does not transfer.

Stale-server caveat that bounds every slice: the harness MCP serves a
different checkout's `dist` (140 registered tools, Code Mode catalog frozen
at 77) while this worktree registers 177 (`00-bootstrap.md` §4). Epic 1/2
tools (`players_snapshot`, `hook_inventory`, …) were therefore never
callable in this epic; classic server-side tools (corpus search, reference
graph, profile/brief) were, partly via the primary's direct `/mcp` HTTP
endpoint. See backlog item **B01** in
[`mcp-interview-backlog.md`](mcp-interview-backlog.md).

## 2. Slice map (one section per sibling slice)

### [`00-bootstrap.md`](00-bootstrap.md) — live harvest & provenance (SwiftOcean)

Dual-track bootstrap (our MCP bridge vs Frost executor surface) on the same
client: one allowed loader refresh via Frost `HttpGet` (288 ms, first try),
then a single full `scripts_harvest` that completed server-side in ~17 min
despite its HTTP response being lost to a cancelled client (956 profile
scripts ingested; 981 corpus files). `game_dump` then degraded honestly —
live sections `null` + `client_offline` caveats after the ban — while its
stored profile report and coverage sections still returned. This slice is
the provenance record: gate evidence (build/typecheck/full suite
1458 pass / 0 fail / 7 skipped at coordinator central verification),
freshness verdict (stale harness MCP, responsive loader, protocol 14 both
sides), corpus query modes, and the read-slice handoff ("do not re-harvest;
query `scripts_search_corpus` / `reference_graph` / `game_brief`").

### [`01-services-instance-map.md`](01-services-instance-map.md) — services & instance map, stored profile only (GoldWolf)

No live client was attached, so this is a stored-profile map, explicitly
**not** live truth. Headline: the profile has **no service inventory at
all** (`inventories.services = []`); the 46-entry list filed under
`inventories.modules` is every distinct `game:GetService("…")` literal in
the corpus, folded in by the source analyzer — the service-inventory
folding bug preserved in §5 below. Service structure is instead derived
from script-path prefixes (CONFIRMED counts: ReplicatedStorage 522,
local-player 215, StarterGui 99, `[nil-parented]` copies 120 = 956), with
replication inferred per area. Script classes, GUI inventory, tags, class
histogram, and instance tree are all unrecorded stored-side. Coverage
matrix caveat: 89 covered / 30 gated / 1 impossible without a scan vs
119/1 with the Frost scan attached — same matrix, different questions.

### [`02-scripts-modules-ui-gui.md`](02-scripts-modules-ui-gui.md) — scripts, modules, UI/GUI, corpus-only (PureDawn)

Module finding is by five corpus-visible mechanisms, dominated by the
custom `Library:Load(name)` loader (447 `local loaded` sites) whose callees
`reference_graph` excludes as low-confidence locals. Measures the silent
500-script graph cap directly (default 500 scripts / 433 calls / 1,026
requires vs `limit:1000` → 982 / 593 / 1,559). GUI inventory ties surfaces
to backing modules/remotes (Paycheck→`GivePaycheck`, Dialog→
`workspace.Dialog`, GuiManager widgets, the `UIEvents` BindableEvent bus,
`GuiTop` overlay). Delivers the two seed-trap verdicts preserved in §5:
both RobloxScripts-project traps are **REFUTED in the Pizza corpus** by
full-scan zero-hit evidence.

### [`03-remotes-economy.md`](03-remotes-economy.md) — remotes & economy, corpus + stored profile (WildLake)

Classifies all 116 profile remote strings: **62 CONFIRMED** call sites
(57 Network-dispatcher names + 3 direct/inbound + 2 Network infra), 4
INFERRED-only, and **50 reclassified as not remotes** (26 sub-action/arg
strings + 24 non-remote constants). Catalogues ~45 direct-instance remotes
(mostly absent from the profile list) and the 3 shadow-traffic remotes from
foreign sessions (73 events, all inbound). Central finding: `dead_remotes`
flags 112/116 dead because the graph excludes every dispatcher call — the
economy runs through `Library:Load("Network")` + `loadedN:Fire/InvokeServer(
"Name",…)` and `SendData("Name","Channel",…)`, invisible to the graph.
Traces economy flows end-to-end (work loop → paycheck cash-out → purchases
→ housing → bundles/codes/streak → jobs/manager → pets) and states
hypotheses **H1–H14** for the parked active-probe slice (§6).

### [`04-player-jobs-cooking-delivery-data.md`](04-player-jobs-cooking-delivery-data.md) — jobs, cooking, delivery, data/save, corpus-only (RedHawk)

Jobs are client-assigned via Network `SendData("ChangeJob","PlayerChannel",…)`
(station touch in `WorkTool`, pizza-tool equip, ChooseJob GUI, On-Break
menus), gated client-side by server-returned `GetJobsCompleted` counts
(thresholds 5/5/5/10). Reconstructs the cooking pipeline (order → dough →
ingredients → oven → slice → box → hand-off) and the delivery custody chain
(box → backpack → vehicle → house entry), with payout itself server-side
and unobserved. Data/save surface is inferred from shared `Enums` code:
`GetDataStore("PizzaPlace1")` / `GetDataStore("Pets10")` handles with
test-store companions, **zero** `GetAsync`/`SetAsync` hits client-side,
plus `DataStoreError` inbound and `GetPlayerInfo`→`isNewPlayer` load
verdicts. States live-only handoff tests **L1–L15** (§6), cross-references
03 by name, and corrects the record on `PlayButtonPressed` (zero payload
args; the graph counts the dispatcher-name string).

### [`06-frost-cross-check.md`](06-frost-cross-check.md) — Frost cross-check, read-only (BrightForest)

Read-only Frost reads (no `execute_script`, no loader refresh, no spy
session) against our corpus on the same build (`place_version 4755`),
different account/job/process. Discrepancy register D1–D15: identity AGREE
on place/build, CHANGED on client/job/account; **5 exact line-level
agreements** (D3 `Animate`, D4 `Paycheck`, D5 `Dragger`, D6 `Library`, D7
`Debug`), 2 size-deltas (D8 `MainModule`, D9 `ClothingIDs`), `LocalMain`
differently-decompiled/failing on both sides (D10), 1 weak agreement (D11),
and inventory non-comparability (D12–D15: Frost 1,675 live remote instances
with a silent 401-item delivery cap vs our 116 profile names / 87 graph
names / 3 shadow remotes). Verdict: Frost = live truth + environment
introspection; our MCP = durable corpus + profile + static graph. Neither
alone suffices for RE, and the two decompilers agree line-for-line on
normal scripts.

## 3. Consolidated architecture narrative

### Boot and entry points

The place boots through ReplicatedStorage-resident shared modules:
`WaitForChild("Library")` (182 inbound graph references), `Enums` (152),
`Debug` (41), `Dialog` (35), `AnimationInfo` (21), `ChristmasEventConfig`
(10) — plus a PlayerGui-side `GuiManager` singleton (111) (01 §2, capped-graph
counts). `MainModule` (238 descendant scripts, 187,949 B root) is the main
feature-client subtree; `LocalMain` (188,818 B, the largest corpus file) is
the PlayerScripts root whose corpus copy is largely a bytecode listing
(02 §1.2, 06 D10). `ReplicaMain` bootstraps replication via
`ReplicaController`. Character control goes through the standard
`PlayerModule` (CameraModule/ControlModule).

### Module sharing: `Library:Load`, not joins, not `getgenv`

There is no concatenated chunk and no environment sharing (02 §2; §5).
Scripts share code four ways (02 §1.3):

1. **Custom loader** — `require(game.ReplicatedStorage:WaitForChild("Library"))`
   then `local loaded = Library:Load("Utility")` etc. (447 hits). The
   `loaded*` locals are the game's real module layer — and exactly what
   `reference_graph` excludes (152 local-callee sites at full load).
2. **Direct `require` of sibling/service instances** (147 `require(script…`
   hits; `GuiManager` requires its eight widget children).
3. **PlayerGui singletons by instance path** — GUIs are cloned from
   StarterGui into PlayerGui at runtime and fetched via
   `PlayerGui:WaitForChild("GuiManager")` / `("UIEvents")` (343 hits), never
   passed around. Every GUI script therefore exists twice in the corpus.
4. **Shared data modules** in ReplicatedStorage (`Enums`, `CustomerDialog`,
   `FriendJoiner`, …).

Consequence for tooling: string-literal `require` capture misses the
dominant `require(...:WaitForChild("Library"))` form entirely (01 §1.2), so
both the profile's `modules` inventory and the graph's requires are
structurally blind to the main binding idiom (backlog B05, B06, B10).

### The Network dispatcher: how the economy actually talks

Three wire patterns coexist (03 §1):

1. **Direct instance remotes** — `workspace.Main.GivePaycheck:FireServer(…)`,
   `workspace.TutorialService.PlayerAction:…`, `workspace.Dialog:…`,
   `script.Parent.Clicked:…`. The graph extracts these (callee last segment).
2. **Network dispatcher (dominant)** — per script,
   `local loadedN = Library:Load("Network")`, then
   `loadedN:FireServer("Name", args…)` / `loadedN:InvokeServer("Name",…)`.
   `LibraryFolder.Network` resolves the name in a handler registry
   (`GetEventHandler`, errors `'%s' is not a valid RemoteFunction` for
   unknown names), so each string is an individually registered
   RemoteEvent/RemoteFunction and the wire args are those *after* the name.
   The sibling API `loaded:SendData("Name","Channel",target,…)` (222 hits)
   routes by channel through the same module. **57 economy verbs live here**
   (purchases, upgrades, pizza assembly, job-adjacent actions, pets) plus
   the job-system-critical `ChangeJob` / `GetJobsCompleted` on
   `PlayerChannel` (04 §1) — all invisible to `reference_graph` remote
   rankings, which is why `dead_remotes` inverts on this game (03 §7).
3. **Sub-action remotes** — one RemoteEvent carries a string sub-action as
   arg 1 (`PlayerAction:FireServer("DraggedToOven",…)`, `Dialog`, `Petting`,
   `FeedPet(food)`, `SetDev*Mode(enum)`). The profile harvester promotes
   these argument strings into its "remotes" inventory (26 of the 116).

Server scripts are entirely unseen (no ServerScriptService/ServerStorage
scripts in a client harvest): prices, validation, debiting, payout amounts,
oven timers, and save/load logic are server-side throughout. Every such
claim in 03/04 is labelled INFERRED from bool-branched InvokeServer returns
and client balance reads — preserved as such in §4.

### GUI ↔ remote ties (the visible surface of the above)

- **Paycheck popup** (`GuiTop.Paycheck`): CashOut button → outbound echo
  `workspace.Main.GivePaycheck:FireServer(p2,p3)`; inbound
  `GivePaycheck.OnClientEvent → ShowCheck(p,p2,p3)` (`p2 ∈ {"Daily Check",
  "Paycheck","Uncashed Paycheck"}`) plus a BindableEvent twin. Pre-check
  `CheckForUncashedChecks:InvokeServer()` (02 §3, 03 §5.2, 04 §3.6).
- **ChooseJob** (`ChooseJob.ChooseJob`): blocked on `_G.IsNewPlayer` ←
  `GetPlayerInfo` invoke; confirm fires dispatcher `PlayButtonPressed`
  (zero payload args); inbound `ChooseJobAgain` handler is an empty stub
  in the decompile (02 §3, 04 §1.2).
- **WorkTool** (job HUD + station logic): `SendData("GetJobsCompleted",…)`
  counts table drives the §1.3 gates; station `changeJob(...)` assignments;
  most cooking/delivery verbs originate here (04 §1–§3).
- **Dialog**: client→server `workspace.Dialog:FireServer(subAction,…)` vs
  server→client `ReplicatedStorage.Dialog` → `workspace.MessageService.Dialog`
  (5–7 args); shadow traffic shows the reverse direction with sub-action
  `"BubbleClicked"` — direction/vocabulary cannot be pinned from either
  source alone (02 §3, 03 §4).
- **GuiManager / UIEvents**: widget library (Window, ListView, Slider,
  TabGroup, …) and a client-local BindableEvent bus
  (`UIEvents.WindowVisibilityChanged.Event:Connect(…)`; no `:Fire` on the
  module itself). `GuiTop` is the overlay parent popups parent into;
  `MainGui` is the persistent base; `Enums.DisabledMenuElements` gates
  Catalog/Teleport/Upgrade/Emotions server-side (02 §3).
- **Shadow-only inbound**: `OvenPizzaReadyAnimation` (67 samples, arg0 =
  `ImageLabel "Bar"` progress instance) and `RefreshOrderBoard` (array of
  ≤4 tables — plausibly the 4 order types of `Enums.OrderNameToIndex`)
  have **zero corpus call sites**; their handlers are not in harvested
  client source (03 §4, 04 §2).

### Jobs → cooking → delivery → paycheck (the gameplay loop)

Roster (04 §1.1): Manager, Cashier, Cook, Pizza Boxer, Delivery, Supplier,
On Break (+ pseudo-entry House). Entry is client-sent but server-applied:
ChooseJob confirm, station touch (`changeJob`), pizza-tool equip
(→ Delivery), On-Break menus (→ On Break), manager `FirePlayer`. Experience
gates withhold gated stations until `JobsCompleted` thresholds (Cook/
Pizza Boxer/Delivery 5, Supplier 10; Cashier ungated in evidence).

Cooking (04 §2): `OrderChosen(name)` (closed 4-order set: CheesePizza,
PepperoniPizza, SausagePizza, MountainDew) → `NewDough` → toppings via
dispatcher `AddIngredientToPizza` (layer order sauce < cheese <
pepperoni=sausage; sausage⊥pepperoni client rule) → oven (must be open;
drag telemetry `DraggedToOven`) → server bake timer × QuickOven tier
(15/50/80% descriptions; durations UNKNOWN) → `NewPizza` → `SlicePizza` /
`SliceObject` → `PlacePizzaSlices` → `AssignPizzaToBox` / `CloseBox` →
hand-off via dispatcher `OrderComplete` (+ inbound
`NofityFoodOrderComplete`, sic) or the no-customer register path.

Delivery (04 §3): becoming Delivery *is* the dispatch (no dispatch remote
exists in evidence). Custody chain is corpus-proven (`GrabbedPizza` →
`PizzaPlacedInsideBox` → `AssignPizzaToBox` → `AddPizzaToBackpack` →
`CloseBox`); routing affordances are telemetry-grade (`DraggedToTruck`,
`DraggedToDelivery`, `TruckLassoEnabled` inbound); hand-off terminus is
house entry (`EnteredHouse` out, `PlayerEnteredHouse` in) — but **no
corpus line ties delivery completion to a payout**. The only confirmed
terminus is indirect: server accrual → inbound `GivePaycheck` →
CashOut echo. There is no wage/tip/trade/sell remote anywhere in the
corpus (03 §5.8: `Trade`/`Wage`/`Salary`/`SellPizza` = 0 hits;
`Tip` hits are all `Multiplier` substrings) — absence is corpus-bounded,
not proof of server-side nonexistence.

### Data / persistence inferences

Everything persistence-related is inference from shared `Enums` code
(04 §4): prod stores `GetDataStore("PizzaPlace1")` and
`GetDataStore("Pets10")`, test companions keyed by
`TestDataStoreVersion = 161`, `= false` guarded fallbacks, and
`Enums.IsTestPlace` (GameId check) almost certainly selecting between them.
**Zero** corpus hits for `GetAsync`/`SetAsync` and zero for `leaderstats`:
no client/shared script touches a store directly, so key schema,
load/save calls, retries, and autosave timing all live in unseen server
scripts. Client-visible mirrors that *may* be persistent (all INFERRED,
decided only by live diff L9/L10): `LocalPlayer.Moneyz.Value` (the balance;
spending is server-debited via bool-branched invokes), JobsCompleted
counts, `Quick*` Player attributes (QuickCashier/QuickOven/QuickDelivery
tiers), pet inventory (separate pet store), house/furniture layout
(`GetFurnitureMemory` → 3 returns), uncashed-check state. Hard client
facts: `GetPlayerInfo:InvokeServer()` → `isNewPlayer` load verdict, and
inbound `DataStoreError(text)` proving saves are attempted mid-session
(timing UNKNOWN). `game.ReplicatedStorage.GlobalData.*` (Holiday, Season,
DoubleTime, …) is server-wide shared state, not per-player save data.

## 4. Confidence and open-questions rollup

### What is CONFIRMED (direct tool result or cited corpus line)

- Place/universe/build identity on both tracks; bootstrap harvest counts
  and corpus/profile sizes (00 §2/§6, 01 §1/§3, 06 §2/D1).
- Line-level cross-track agreement: Frost decompile line numbers match our
  corpus exactly on `Animate` (270/334/345), `Paycheck` (256/278/279),
  `Dragger`, `Library`, `Debug` (06 D3–D7).
- Module-sharing mechanisms and GUI↔remote ties in 02 §3 (substring + graph
  agreement for Paycheck/Dialog; single-source Medium where marked).
- Remote classification arithmetic in 03: 62 CONFIRMED + 4 INFERRED-only +
  50 not-remotes = 116 profile strings (disjoint, exhaustive); shadow store
  = 73 events / 3 remotes, all inbound, foreign clients.
- Job entry/gate call sites, cooking station predicates, delivery custody
  verbs, DataStore handle names, and zero-hit absences (`GetAsync`,
  `SetAsync`, `leaderstats`, `Trade`/`Wage`/`Salary`/`SellPizza`,
  `OvenPizzaReadyAnimation` in corpus) — each with `scannedBytes` proof
  (04 §1–§4, 03 §5.8).
- The 500-script graph cap and its mechanism (`loadCorpusScripts` default,
  `src/tools.ts:1874`; `limit:1000` → 982 scripts) (01 §5, 02 §1.1).

### Live-unverified (no live client in slices 01–04; different job in 06)

- **All instance-level truth** (services present, tree, class histogram,
  current Workspace content, per-player state): stored-side only in 01;
  Frost's live counts in 06 are a different server instance and cannot
  retro-verify the harvest snapshot.
- **All outbound remote schemas**: static call-site text only (03 §4).
  Zero traffic evidence exists for any of the 62 CONFIRMED names; the
  shadow store corroborates only 3 inbound remotes from other sessions.
- **All gameplay dynamics**: oven durations/quality states, customer spawn
  cadence/patience, delivery payout anatomy (amount, distance/timer/tip
  components, accrual timing), Supplier restock loop beyond the supply-belt
  drag, Manager grant mechanism, `ChooseJobAgain`/`TruckLassoEnabled`/
  `PlayerEnteredHouse` semantics (04 §2–§3, §6–§7).
- **`LocalMain` content** on both tracks: Frost decompile fails (HTTP 400
  control-flow), our corpus copy is largely a bytecode listing (06 D10) —
  handlers for shadow-only remotes plausibly live there, unprovable today.

### INFERRED server-only claims (deciding logic unseen — do not cite as fact)

Server validates every purchase/upgrade (bool-branch inference, 03 §5);
server computes JobsCompleted counts and applies job/team assignment
(04 §1.3–§1.4); server owns oven timers, customer spawns, order matching,
delivery assignment and payout accrual (04 §2–§3); `Moneyz`, Quick*
attributes, pet/furniture state, and uncashed checks persist across
sessions (04 §4.3 — every row INFERRED except store names);
`DataStoreError` implies mid-session save attempts (timing UNKNOWN,
04 §4.4); Manager is granted server-side (04 §1.4). Each is paired with a
deciding parked test in §6 (H/L lists) — none has been run.

### Stale-server and measurement caveats (apply to every number above)

- Harness serves 140 tools (catalog frozen at 77) vs this worktree's 177;
  Epic 1/2 tools were uncallable (00 §4). Any "tool X returned…" claim is
  about the stale surface unless a slice says otherwise.
- `reference_graph` totals are cap-relative by default (500 of 981/982
  scripts; 481 scripts' remote calls/requires silently absent) and
  duplicate-inflated by `[nil-parented]`/StarterGui clones (01 §5, 03 §7).
- Three script universes coexist unreconciled: profile 956, corpus files
  981→982, graph 500 (982 at `limit:1000`). Three remote universes likewise:
  profile 116 names, graph 87 callee names, shadow 3 (03 §7, 06 D12–D13).
- Counts by service in 01 are path-prefix arithmetic over stored strings;
  script *classes* are UNKNOWN stored-side (bare strings).
- Harvest prefix-truncation scope is unquantified per file (00 §8);
  zero-hit verdicts on the largest files (`LocalMain`, `MainModule`)
  inherit that bound — the seed-trap zeros in 02 §4 are the partial
  exception (11 spellings, full scans, High confidence with that caveat).

## 5. Seed-trap verdicts (preserved verbatim from their owning slices)

| Trap | Verdict in this epic | Owner |
| --- | --- | --- |
| Chunk-local UI / `native_panel` helpers (`local UI` table ≠ global `UI`/`Core.Menu.surface`; bridge = merge-helpers + rebind) | **REFUTED in Pizza corpus** (High): 11 spellings (`native_panel`, `buildFallbackUi`, `Core.Menu`, `installSurface`, `getgenv`, …) all 0 hits over full 4,694,347 B scans; Pizza UI sharing is GuiManager + UIEvents by instance path. Trap remains CONFIRMED only inside the RobloxScripts joined chunk (mem evidence, not corpus-verifiable here). Applying that bridge to Pizza scripts would be a category error. | 02 §4 Trap 1 |
| Joined-first shared modules vs later `local UI` (shared engine cannot see a project-local declared after the join; fix = rawset global + fill in place) | **REFUTED in Pizza corpus — architecture avoids it** (High): no joins at all (981 individual chunks), lookup by instance path at runtime, `getgenv` = 0 hits; the sole `local UI =` match is `local ui = nil` noise. Pizza's analogous risk is StarterGui→PlayerGui clone drift + `[nil-parented]` clones. Project-scope half CONFIRMED by mem evidence only. | 02 §4 Trap 2 |
| Profile service-inventory folding bug (`inventories.modules` holds GetService literals; `inventories.services` empty) | **CONFIRMED bug, mechanism in this worktree's source**: `sourceAnalyzer.ts:449-455` folds `GetService("X")` string args into the same `requires` list as `require` targets (and misses the dominant `require(…:WaitForChild("Library"))` form — identifier, not string token); `profile.ts:529-541` folds every requires target into `modules`. Result: "modules: 46" = canonical service class names, `services: []`, report §5 "no data" — while §4 of the same report already computes a by-service histogram it never uses. | 01 §1.2, §5 |

Related preserved verdict (06 D13, corroborated by 03 §1/§7): the
116-vs-87-vs-3 remote-vocabulary split is a **universe mismatch, not a
counting bug** in `dead_remotes`' shadow join (`seenInTraffic: 0` is
correct — no shadow remote's last segment is in the profile inventory);
the live defect is the missing merged catalogue plus the
dispatcher-exclusion inversion (backlog B04).

## 6. Active-probe slice 05: PARKED — and the untested hypotheses it would run

Slice 05 does not exist and was not written. Parked because, jointly:
the bootstrap account is permanently banned (external/unrelated per the
user, confirmed to the coordinator — `00-bootstrap.md` §2/§6); the current
Frost client is a **different account/job with no loader attached**
(06 §1); and the harness MCP is stale (140 vs this worktree's 177), so
Epic 1/2 live tools cannot be dispatched through it at all (`00-bootstrap.md`
§4). No new live calls were made by slices 01–04/06 or this synthesis.

The hypotheses below are **pointers only** — compact titles with slice
refs. Full remote+args+expected-observable+falsifier text lives in the
owning slice and is deliberately not duplicated here. Run order note from
04 §6: "shadow-capture the legit client call first, then mutate one field"
(03 §6 convention); expendable account only.

### 03 §6 — economy hypotheses H1–H14 (untested)

| ID | Pointer (full text: 03-remotes-economy.md §6) |
| --- | --- |
| H1 | Paycheck cash-out echo replay — balance ↑ exactly once? |
| H2 | `CheckForUncashedChecks` gate correlates with H1 |
| H3 | `BuyCatalogItem` qty semantics (1 vs 2 vs clamp) |
| H4 | `BuyHouseUpgradeWithCoins` insufficient-funds refusal |
| H5 | `BuyPresentCoins` 1-arg vs 2-arg shape — which succeeds |
| H6 | `BuyCoinBundle` name-keyed, no price arg forgeable |
| H7 | `RedeemCode` free-text invalid-code no-op |
| H8 | `LoginStreakClaimed` double-fire idempotence |
| H9 | `OrderComplete` spoof without make-pizza chain (= L6, run once) |
| H10 | `SlicePizza` server-copy flag visibility to a second client |
| H11 | `PlayerAction` tutorial-spoof boundary (no Moneyz change) |
| H12 | `FirePlayer` as non-manager — silently ignored? (= L13) |
| H13 | `FeedPet` food-string enum enforcement |
| H14 | Dispatcher negative control — typo name errors client-side pre-wire |

### 04 §6 — live-only handoff L1–L15 (untested)

| ID | Pointer (full text: 04-player-jobs-cooking-delivery-data.md §6) |
| --- | --- |
| L1 | Station auto-assign + JobsCompleted gate refusal at 0 vs 5 |
| L2 | `GetJobsCompleted` arg `10` meaning; count persistence |
| L3 | Pizza-tool equip → Delivery switch trigger |
| L4 | Oven load→ready durations vs QuickOven 15/50/80% tiers |
| L5 | Topping exclusion: client rule vs server verdict on bypass |
| L6 | `OrderComplete` spoof boundary (= H9, run once jointly) |
| L7 | Delivery payout anatomy — Moneyz delta timing/amount, near vs far |
| L8 | `TruckLassoEnabled` arg polarity/instances |
| L9 | Persistence diff — leave/rejoin snapshot of every §4.3 field |
| L10 | Autosave trigger hunt (leave-at-t+5s vs idle vs cash-out-then-leave) |
| L11 | `GetPlayerInfo` fresh-vs-veteran verdict |
| L12 | Supplier gate refusal + legit restock loop capture |
| L13 | Manager grant path + `FirePlayer` authority (= H12) |
| L14 | `ChooseJobAgain` push — does the chooser reopen? |
| L15 | House-entry delivery link (`EnteredHouse` ↔ payout timing) |

Deliberately overlapping pairs (H9=L6, H12=L13) must be run **once,
jointly**, not twice. Prerequisites for any of them: fresh loader attach
on an account the user accepts as expendable, MCP restarted from this
worktree's dist (177 tools), and pacing instead of a full-place harvest
blast as general hygiene (00 §7.5) — a hygiene note, not a claim about
the unrelated bootstrap ban.

## 7. How to re-run / refresh this research

1. **Restart the MCP from this worktree's fresh `dist`** (not Lab#3):
   `npm run build` here, point the harness `roblox` MCP config at this
   tree's `dist/server.js`, start a new session. Verify with
   `tool_search{query:"players_snapshot"}` (must exist) and
   `executor_tools_status{summaryOnly:true}` — expect **177 registered**,
   not 140 (00 §4). Until this restart, Epic 1/2 tools do not exist.
2. **Re-paste the loader once** in the executor on the expendable account:
   `loadstring(game:HttpGet("http://127.0.0.1:8787/loader.lua"))()` (the
   00 §5 method; loopback `HttpGet` worked first-try, 288 ms). Confirm
   `bridge_attach` shows the client and protocol `14` matches on both
   sides (`src/bridge.ts` / `roblox/loader.lua`).
3. **ONE harvest**: `scripts_harvest{placeId:192800}` once, server-side,
   and let it drain — never re-run it to "read" the map (00 §7.1). Prefer
   a transport whose cancellation cannot orphan the response (backlog
   B14); note the corpus lands in the *serving* process's
   `.roblox-mcp/corpus`, so after step 1 the corpus is this worktree's.
4. **Read corpus-first**: `scripts_search_corpus` (substring/semantic/
   constants, always raise `limit` deliberately — clamps are never
   silent), `reference_graph` **with `limit:1000`** (default silently
   loads 500 of ~982), `game_brief` / `game_profile_report` for the
   stored profile. Frost-side reads (`list_game_scripts`,
   `search_scripts`, `decompile_script`, `list_remotes`,
   `get_game_notes`) remain available without the loader for live truth
   (00 §7.3) — read-only unless an active probe is explicitly in scope.
5. **Re-derive, don't re-trust**: recompute the 01 §1–§2 inventories
   (service-prefix counts, modules/services split) and the 03 §2 remote
   classification against the fresh corpus before citing either; script
   totals will churn with the server population (06 §2).
6. **Active probing only as the parked slice**: §6 H/L items, one field
   mutated at a time after shadow-capturing the legit call, expendable
   account, loader attached by that slice's own call.

## 8. MCP interview backlog pointer

Every sibling `## MCP Interview` section was harvested into
[`mcp-interview-backlog.md`](mcp-interview-backlog.md): **186 raw bullets**
(180 across the canonical seven subsections + 6 in 06's extra
`Frost-vs-ours` subsection; 03 has no Wishlist heading), deduped into
ranked backlog items **B01–B35** with slice+subsection attributions,
owning files per the repo's where-to-change table, and a proposed-tools
index (name + args sketch + gate + owner). Worked-well items are kept as
regression guards **W01–W13** in that document's separate section. Counts
in the backlog header are the authoritative tally; this pointer repeats
them so a reader of the index alone sees the shape of the follow-up work.

