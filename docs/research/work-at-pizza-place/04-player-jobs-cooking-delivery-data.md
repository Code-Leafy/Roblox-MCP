# Work at a Pizza Place — player jobs, cooking, delivery & data/save (corpus only)

Cell: `roblox-mcp--5xvyr-mxxc6bvn8l9` · Epic: `roblox-mcp--5xvyr-mxxc6btdvci` ·
Worker: RedHawk (`muse-ember-1.1-free`) · Coordinator: WiseWolf · Remake after prior worker killed with no draft.

**Scope honoured:** harvested corpus + stored profile evidence only, via the stale
140-tool harness surface (`scripts_search_corpus`, `reference_graph`).
**No flow was run, nothing was teleported to or fired, no re-harvest, and Frost
was not used.** The bootstrap account is gone/post-ban (00-bootstrap §§2,6), so
there was no live client to misuse anyway. Server-side handlers are unseen
(no server scripts in the corpus, 03 §1): every server behaviour below is
labelled **INFERRED** unless a client/shared-code line proves it.

Labels: **CONFIRMED** = corpus line(s) quoted; **INFERRED** = follows from
client evidence but the deciding logic is server-side/unseen; **UNKNOWN** =
searched for, not found or not retrievable line-by-line.

Path abbreviations: `…PlayerGui…` = `game.Players.asdasfdgfh44.PlayerGui.`,
`…RS…` = `game.ReplicatedStorage.`. `WorkTool` below =
`…PlayerGui.WorkTool` (the one distinct copy; StarterGui twins exist for the
GUI scripts and are not re-cited). `[nil]…PizzaToolLocal` copies are the same
Backpack tool script decompiled per player; the canonical copy is
`game.ReplicatedStorage.Supplies.PizzaTool.PizzaToolLocal`.

## 0. Sources and method

Provenance is 00-bootstrap §§6–7 (place 192800, profile captured
`2026-12-21T16:56:05.369Z`, corpus 981–982 files / 4,694,347 scanned bytes per
query in this slice, `reference_graph` capped at 500 scripts). 03-remotes-economy
is cross-referenced by remote name in §5; nothing in 03 was edited. 06-frost-cross-check
was read for cross-track caveats (different account/job, same place_version 4755).

Method: batched `scripts_search_corpus` by system (jobs, cooking, delivery,
data/save), substring for names/one-line call sites, semantic only for
discovery, plus two `reference_graph{action:"script"}` calls (`WorkTool`,
`ChooseJob`). ~40 corpus queries total; every query reports
`scannedBytes: 4694347` and honest `totalHits/truncated`. Two `reference_graph`
script calls: `WorkTool` (large call list, dispatcher sites `localCallee:true`
as in 03 §1) and `ChooseJob` (2 calls + 8 requires — §1).

## 1. Player jobs: roster, entry points, gates, state machines

### 1.1 Roster (CONFIRMED, two independent client lists)

- `…MainGui.Menu.PlayerList.PlayerList:40` fallback roster, verbatim:
  `{ "Manager", "Cashier", "Cook", "Pizza Boxer", "Delivery", "Supplier", "On Break" }`
  — PlayerList used it when the live team roster is unavailable (decompile
  `or {…}` fragment; trigger INFERRED).
- `…ChooseJob.ChooseJob.ChooseJob:299–303` difficulty/colour table:

  | Job | Difficulty | Colour |
  | --- | --- | --- |
  | Cashier | Easy | `Color3.fromRGB(0, 179, 255)` |
  | Cook | Hard | `Color3.fromRGB(203, 0, 0)` |
  | Pizza Boxer | Medium | `Color3.fromRGB(223, 179, 0)` |
  | Delivery | Medium | `Color3.fromRGB(223, 179, 0)` |
  | Supplier | Hard | `Color3.fromRGB(203, 0, 0)` |

  Manager, On Break and House are **absent** from this table (the table is
  complete in the `Difficulty` search: lines 299–303, then rendering code at
  :370–374). Colours/difficulties are presentation only — no payout values are
  attached client-side (CONFIRMED absence at these lines; payout itself is
  server-side, §3).
- Numeric job enums (partial retrieval, CONFIRMED): `…RS.Enums:1729–1740`
  `["Pizza Boxer"] = 106` / `[106] = "Pizza Boxer"`,
  `Supplier = 1` / `[1] = "Supplier"`. A second `Supplier = 1` at `Enums:2135`
  belongs to another table (unknown which — not probed further).
  Other jobs' numeric ids: UNKNOWN (not retrieved; cost note in Interview).
- `House` is a pseudo-entry in the ChooseJob list: `ChooseJob:369`
  `if job[1] == "House" or not (isNewPlayer and v4[job[1]]) then` — i.e. House
  bypasses the new-player difficulty suppression that applies to real jobs.
  Rendering: `jobName.Difficulty.TextLabel.Text = v4[job[1]].Difficulty` (:372).
  INFERRED: new players (`isNewPlayer`, §4) do not see difficulty labels for
  jobs; House (housing focus) is always listed.

Teams: bootstrap recorded the harvest player on team Delivery, then Cashier
post-ban (00-bootstrap §2/§6), and 06 recorded team `On Break` — job ↔ team
mapping is server-applied (CONFIRMED only that teams carry these names).

### 1.2 Entry points (all CONFIRMED call sites)

1. **ChooseJob GUI** (`…PlayerGui.ChooseJob.ChooseJob.ChooseJob`, StarterGui
   twin identical). Requires at :3–6 `Enums`, `Debug`, `Library`, `FriendJoiner`;
   `jobs = {}` at :25; focus instances per job (`workspace.Focuses.CashierFocus`
   :179, `workspace.Focuses.SupplierFocus` :203, and by pattern the others in
   the :177–213 list — only Cashier/Supplier focus lines were surfaced by the
   `Cashier`/`Supplier` searches, rest INFERRED by symmetry).
   Flow: block until `_G.IsNewPlayer ~= nil` (:161) ← `GetPlayerInfo` (§4) →
   list jobs (difficulty suppressed for new players, :369) → confirm fires
   dispatcher `PlayButtonPressed` (`ChooseJob:512`:
   `loaded4:FireServer("PlayButtonPressed")` — zero payload args, consistent
   with 03 §2.1 "no args"; the graph's `argCount:1`/`argTypes:["string"]` at
   :512 counts the dispatcher-name string itself, not a payload argument) and
   a **new inbound** `workspace.Main.ChooseJobAgain.OnClientEvent`
   handler exists at :566 (`function() end` — empty body in the decompile;
   server can re-open the job chooser, purpose INFERRED).
2. **Station touch (`WorkTool.changeJob`)**: `function changeJob(p)` (:101) →
   `loaded:SendData("ChangeJob", "PlayerChannel", nil, p)` (:105). Called at
   stations: `changeJob("Cook")` :410/:660/:836/:846, `changeJob("Pizza Boxer")`
   :444/:754/:890/:910/:916, `changeJob("Cashier")` :595,
   `changeJob("Supplier")` :922. So touching/using a station auto-assigns that
   job (CONFIRMED calls; exact touch predicate per site UNKNOWN — surrounding
   lines were not retrievable, see Interview).
3. **Tool equip (`PizzaToolLocal`)**: `loaded:SendData("ChangeJob", "PlayerChannel", nil, "Delivery")`
   at `PizzaToolLocal:24` (all nil-parented/Backpack copies agree). INFERRED
   trigger: equipping/grabbing the pizza tool puts the player on Delivery duty
   (same script fires `GrabbedPizza` :18 and requests `RefreshJobsCompleted`
   :73 — context in §3).
4. **On Break menus**: `SendData("ChangeJob", "PlayerChannel", nil, "On Break")`
   at `…MainGui.Menu.AvatarEditor.AvatarEditor:490` and
   `…PlayerScripts.Music:242` (two unrelated GUIs offer the same verbatim call;
   exact click predicates UNKNOWN).
5. **Manager powers** (`…Gui.ManagerPowers.LocalManagerPowers`): dispatcher
   `FirePlayer(current_Player.Value)` (:74, 03 §2.1 CONFIRMED) and GUI
   sub-actions including `click("QuitJob")` (:118–119, `scrollingFrame.QuitJob.Button.MouseButton1Click`).
   Lines :64–65 special-case `"QuitJob"`/`"Fire"` in a count/permission
   expression (`p ~= "QuitJob" and p ~= "Fire" and v[p] ~= 0` …) — exact rule
   UNKNOWN from the fragments. `Enums:1074` (semantic hit, verbatim):
   `ManagerTeleport = "Teleports you to the manager's chair as soon as the manager quits their job."`
   — a carried-over chair claim, INFERRED perk/object, not a remote.
6. **First-job tutorial**: `…Tutorial.LocalTutorial:112` waits
   `while _G.FirstJobName == nil do`, and :117 branches on
   `IsNewPlayer and _G.FirstJobName` — first-job selection is tutorial-driven
   for new players (CONFIRMED fragments; full tutorial state machine is
   slice-02 territory, not reconstructed here).

### 1.3 The JobsCompleted gate (CONFIRMED client-side, INFERRED server-side)

`WorkTool:42–43`:
`local v5 = loaded:SendData("GetJobsCompleted", "PlayerChannel", 10) or loaded:SendData("GetJobsCompleted", "PlayerChannel", 10)`
— the client obtains a counts table `v5` from the server channel (CONFIRMED:
the return value is used as a table; INFERRED: server computes lifetime/session
counts). The trailing `10` arg's meaning is UNKNOWN (retry/timeout/flags all
possible; do not guess — L2 in §6). Defaults `v5` covers at :46–49
(`Cashier = 0`, `["Pizza Boxer"] = 0`, `Supplier = 0` fragments).
`WorkTool:66` threshold table (decompiler name `_`):
`{ Cook = 5, ["Pizza Boxer"] = 5, Delivery = 5, Supplier = 10 }`.
Gate sites (CONFIRMED fragments):

- Pizza Boxer: `changeJob("Pizza Boxer")` then `if v5["Pizza Boxer"] < 5 then`
  (:910/:912 and :916/:918), and :890/:892 adds `and part:FindFirstChild("Logo")`.
- Supplier: `changeJob("Supplier")` (:922) then `if v5.Supplier < 10 then` (:924).
- Cook sites (:410/:660/:836/:846) show `changeJob("Cook")` with no `< 5` line
  surfaced in these searches; same-pattern INFERRED from :66.

Reading: station touch assigns the job immediately, but the gated work
feature/menu behind the `< n` check is withheld until the player has completed
5 (Supplier: 10) jobs of that type — experience unlocks, INFERRED. Whether
`v5` counts are lifetime-persistent or per-session is UNKNOWN (§4, L9).

Refresh path (bidir, CONFIRMED): inbound
`workspace.Main.RefreshJobsCompleted.OnClientEvent(p)` — `WorkTool:52`,
`PizzaToolLocal:33` (and DewTool copy); outbound
`workspace.Main.RefreshJobsCompleted:FireServer()` — `PizzaToolLocal:73`.
INFERRED: client requests a recount on tool equip; server pushes updates after
job completions. Arg `p` shape UNKNOWN (graph types would say `expr`).

### 1.4 Per-job state machines (transitions; server assignment INFERRED where noted)

Common skeleton (CONFIRMED verbs):
`On Break ⇄ <any job>` via ChooseJob confirm / station `changeJob` / tool
`ChangeJob` SendData; `<job> → On Break` via the two On-Break menus;
`<job> → On Break` forced by manager `FirePlayer` (server effect INFERRED,
03 H12). Job value itself travels only over the Network `SendData`
`PlayerChannel` (03 §1) — there is **no** `ChangeJob` FireServer remote in the
57-name dispatcher list; `reference_graph` cannot see it (Interview).

- **Cashier**: enter via ChooseJob or station (`WorkTool:595`). Work loop:
  customer NPC arrives (`workspace.Customers` child events, §2) → `NPCDialog`
  order bubble (Dialog remote, 03 §3) → `OrderChosen(p.Name)` out
  (`FoodMenu:24`) → maker completes → register path
  `RegisterButtonPressedNoCustomer(v13, part)` when no customer (:618) or
  `OrderComplete` (§2). `QuickCashier` attribute shortens dialog waits
  (NPCDialog:23 `0.3 * (1 - quickCashier)`, :296 `wait(6 * (1 - quickCashier))`;
  tiers `Enums:164–172` Quick Cashier I/II — upgrade purchase path is 03 §5,
  persistence INFERRED §4).
- **Cook**: enter via station touch (:410/:660/:836/:846). Pipeline in §2:
  dough → ingredients → oven → slice. Gated at 5 completions (INFERRED pattern).
- **Pizza Boxer**: enter via station (:444/:754/:890/:910/:916), gated <5
  (:892/:912/:918). Work verbs are the box chain in §2/§3 (`AssignPizzaToBox`,
  `CloseBox`, topping GUI rules :1218–1219 are in WorkTool which serves both
  cook/boxer flows — which job owns :1218 is UNKNOWN).
- **Delivery**: enter via pizza-tool equip (`PizzaToolLocal:24`) or ChooseJob.
  Loop in §3. (Bootstrap player was on team Delivery with the tool equipped —
  consistent, not proof of the trigger.)
- **Supplier**: enter via station (:922), gated <10 (:924), Hard difficulty.
  Corpus-visible verbs are only the supply-belt drag (`DraggedToSupplyBelt`,
  §2) and `SupplyBox` as a cutable (`Enums:30`) — the restock loop's remotes
  are NOT in this corpus evidence (UNKNOWN; do not import third-party
  "supplier.lua" hub behaviour as game behaviour).
- **Manager**: not choosable from the difficulty table (absence CONFIRMED);
  powers GUI (§1.2.5) + `FirePlayer`. How Manager is granted: UNKNOWN
  (server-side election/assignment INFERRED).
- **On Break**: idle state; entered from AvatarEditor/Music menus; left via
  any entry point above. No work verbs found for it (absence bounded by the
  searches run).

## 2. Cooking pipeline (orders → ingredients → oven → slice → box)

### 2.1 Orders (the demand side)

- Order names are a closed 4-set, CONFIRMED twice over:
  `…RS.Enums:1592` `Enums.OrderNameToIndex = { CheesePizza = 1, PepperoniPizza = 2, SausagePizza = 3, MountainDew = 4 }`,
  reverse table `OrderIndexToName` :1594, board icons `Enums.OrderBoardImages` :1596+.
- Cashier-side UI (`…FoodMenu.Hint.FoodMenu`): buttons
  `WaitForChild("CheesePizza"|"PepperoniPizza"|"SausagePizza"|"MountainDew")` :7–10;
  choosing fires `workspace.GameService.OrderChosen:FireServer(p.Name)` :24 (03 §3).
  Hint text: `"Tell The Cashier Your Order"` :26; on mismatch
  `"The cashier messed up your order. Try again."` :63 (CONFIRMED strings —
  the order-match check itself is server-side INFERRED).
- Customers: `workspace.Customers` folder; client watches
  `ChildAdded`/`ChildRemoved` (`NPCDialog:208–216`, also :147/:165 guard
  `k.Parent.Parent == workspace.Customers` + `ClickableBubble`).
  `…RS.Enums:751` `Enums.CustomerStates = {` exists (contents UNKNOWN — not
  retrievable by line search). `Debug.FastCustomerSpawn` (`Debug:37`) is a dev
  flag. Customer spawn cadence/patience timers: UNKNOWN (server-side INFERRED;
  no client timer found — semantic "oven bake timer" query returned only junk,
  §7).
- Completion/board: outbound dispatcher `OrderComplete(v4, v13, part.Parent)`
  (`WorkTool:626`, 03 §2.1); inbound `workspace.GameService.NofityFoodOrderComplete`
  (sic — misspelled in-game) `OnClientEvent(p, p2, p3)` (`FoodMenu:57`),
  `(p, p2)` (`WorkTool:73`, 03 §3); inbound shadow-only
  `RefreshOrderBoard` with array-of-≤4-tables samples (03 §4). INFERRED
  correlation: ≤4 board slots ↔ 4 order types (`OrderNameToIndex`) ↔ 4 shadow
  tables. No-customer register path: `RegisterButtonPressedNoCustomer(v13, part)`
  (`WorkTool:618`, GameService, 03 §3).

### 2.2 Stations and ingredients (CONFIRMED fragments, WorkTool unless noted)

| Stage | Evidence | Label |
| --- | --- | --- |
| Dough creation | `workspace.TutorialService.NewDough:FireServer(part)` :843; `Dough` is cutable `Enums:30` | call CONFIRMED; stage position INFERRED |
| Conveyor | `PlayerAction:FireServer("DraggedToConvayer", true)` :380 (sic "Convayer") | telemetry-grade (03 §2.4); physical drag CONFIRMED by handler context |
| Supply belt / Dew belt | `DraggedToSupplyBelt` :394; `target.Name == "DewBelt" and (v.Name == "Dew" or v.Name == "MountainDew")` :1059; `MountainDew` cutable `Enums:30,35` | CONFIRMED branches |
| Ingredients set | table fragments `Pepperoni = true` :641, `TomatoSauce = true` :643; layer order `({ TomatoSauce = 1, Cheese = 2, Pepperoni = 3, Sausage = 3 })[part.Name]` :672 | set membership CONFIRMED for those two; full set INFERRED {TomatoSauce, Cheese, Pepperoni, Sausage} |
| Topping mutual exclusion | :1218–1219 `name ~= "Sausage" or not target.SG.Frame:FindFirstChild("Pepperoni")` and mirror for Pepperoni | client drag-GUI rule CONFIRMED; server re-validation INFERRED |
| Add ingredient | dispatcher `AddIngredientToPizza(target, name)` :338 (single site) | CONFIRMED (03 §2.1) |
| Oven load | `v.Name == "Dough" and target.Parent.Name == "Oven"` :381 → `DraggedToOven(target.Parent)` :382; load branch also requires `target.Parent.IsOpen.Value` :1073; oven enumeration `workspace.Ovens:GetChildren()` :861, :873 (two loops, likely free-oven search — purpose INFERRED); `script.OvenSpot.Enabled = false` :474 (spot marker toggle, carrying-state INFERRED) | predicates CONFIRMED |
| Oven speed upgrades | `Enums:124–139` Quick Oven I/II/III descriptions `"Ovens cook 15% faster"` / `50%` / `80%` | descriptions CONFIRMED; timer values/durations UNKNOWN (server) |
| Oven ready | **zero corpus hits** for `OvenPizzaReadyAnimation` (this slice); shadow-only inbound (03 §4: 67 samples, arg0 = `ImageLabel "Bar"` under `Workspace.Ovens.Oven[n].Door.Meter.SurfaceGui.ProgressBar.Bar`) | inbound existence CONFIRMED via 03 shadow; client handler location UNKNOWN (not in corpus scripts — likely LocalMain bytecode, cf. 06 D10) |
| Bake complete → pizza | `workspace.TutorialService.NewPizza:FireServer(part)` :907 | call CONFIRMED; dough→pizza transition INFERRED |
| Sauce check on oven pull | `part.SG.Frame:FindFirstChild("TomatoSauce")` :855, :881 (two sites) | CONFIRMED fragments; branch meaning UNKNOWN |
| Slicing | dispatcher `SlicePizza(part, waitForServerCopy)` :720; `SliceObject(part)` :795; `Enums.Cutables = { Dough = true, MountainDew = true, BoxOpen = true, SupplyBox = true }` :30 | CONFIRMED; `waitForServerCopy` semantics = 03 H10 |
| Slice placement | `workspace.Main.PlacePizzaSlices:FireServer(parent, frame.CFrame)` (`PizzaToolLocal:67`) | CONFIRMED (03 §3); plating/serving purpose INFERRED |
| Boxing | dispatcher `AssignPizzaToBox(pizzaOrTarget, nilOrBox)` :1114/:1124/:1138 (03 §2.1); `CloseBox(part)` :772; `OpenDrawer` :749 (03) | CONFIRMED |

Pipeline (arrows labelled): order chosen (Cashier) → dough (NewDough) →
sauce/toppings on prep surface (AddIngredientToPizza; layer order
sauce<cheese<pepperoni=sausage; sausage⊥pepperoni) → oven (must be open;
drag telemetry DraggedToOven) → baking (server timer × QuickOven tier;
progress SurfaceGui bar; ready signal shadow-only) → pizza (NewPizza) →
slice (SlicePizza/SliceObject; PlacePizzaSlices) → box (AssignPizzaToBox,
CloseBox) → hand-off (`OrderComplete` / register-no-customer path).
Timer durations, burn/quality states, oven capacity: UNKNOWN — no client
constants surfaced (semantic timer search found only `TimerEnum` error
strings in `LibraryFolder.Utilities.Timer:13`, unrelated).

## 3. Delivery loop (dispatch → custody → routing → payout)

What the corpus actually proves is custody + affordances; dispatch/routing
decisions and payout amounts are server-side (INFERRED below, tested only in §6).

1. **Dispatch = job assignment.** No `DeliverPizza`/`Dispatch` remote exists in
   the searched evidence (semantic delivery queries surfaced no such verb;
   absence is corpus-bounded). Becoming Delivery is the SendData
   `ChangeJob` of §1.2.3. Which order/customer a driver serves is assigned
   server-side INFERRED (order board §2.1 is the only client-visible queue).
2. **Custody chain** (CONFIRMED sites, WorkTool/PizzaToolLocal):
   `GrabbedPizza` PlayerAction (`PizzaToolLocal:18`, `WorkTool:782`) →
   `PizzaPlacedInsideBox` PlayerAction with target (`WorkTool:463`, 03 §2.4) →
   `AssignPizzaToBox` (:1114–1138) → `AddPizzaToBackpack(part.Parent)` (:785) →
   `CloseBox(part)` (:772) with `BoxOpened`/`ClosedBox` PlayerAction telemetry
   (:458/:777). `CloseBox` precedes backpacking in line order at one site
   (:772 before :785) — exact per-site sequencing UNKNOWN.
3. **Routing affordances** (CONFIRMED fragments): generic drag start
   `workspace.GameService.DraggingStarted(v)` (:814, 03 §3);
   `PlayerAction "DraggedToTruck", true` (:401), `"DraggedToDelivery", true`
   (:389) — telemetry-grade per 03 §2.4, physical meaning INFERRED (pizza
   dragged onto truck / into delivery position). Inbound
   `workspace.GameService.TruckLassoEnabled.OnClientEvent(p, instance, instance2, p2)`
   (`…PlayerScripts.VehicleCamera:26`, single site) — a truck-lasso enable/
   disable signal exists; polarity per argUNKNOWN (name only).
4. **Vehicles**: `DeliveryBike` gear — `script.Parent.CreateBike:InvokeServer(Tool, Torso)`
   (`BikeScript:360`, canonical `…RS.MainModule.Gear.DeliveryBike.BikeScript`),
   `CleanupBike` twin (03 §3); catalogue entries `Enums:944–953`
   (`DeliveryBike`, `NameId = "DeliveryBike"`, description key) and
   `Enums:1078` `"Deliver pizzas in a timley manner with this speedy bike"` (sic);
   `…RS.VehicleProperties:5` `["Delivery Car"] = {`. Vehicle choice is an
   inventory/equip item (INFERRED — BuyCatalogItem/SelectCar paths are 03 §5.3).
5. **Hand-off terminus**: `PlayerAction "EnteredHouse", true`
   (`…PlayerScripts.FurnitureStreaming:363`) out, and inbound
   `workspace.Main.PlayerEnteredHouse.OnClientEvent(p, p2)` (:495) — entering a
   house is a streamed, server-notified event (CONFIRMED shapes; args UNKNOWN).
   INFERRED: delivery completes on house entry with boxed pizza (customer
   NPC/dialog there via `workspace.Dialog`, 03 §3), but **no corpus line ties
   EnteredHouse to a payout or order-complete call** — the link is inference.
6. **Payout**: none visible. 03 §5.8 proved `Wage`/`Salary`/`Tip`(=only
   `Multiplier` substrings)/`SellPizza` produce no economy remote in corpus;
   this slice's searches add no payout verb. CONFIRMED terminus is indirect:
   server accrual → inbound `workspace.Main.GivePaycheck` `ShowCheck(p,p2,p3)`
   with `p2 ∈ {"Daily Check","Paycheck","Uncashed Paycheck"}` and the `CashOut`
   button echo (03 §5.2, re-verified here: `Paycheck:45` table key,
   `Paycheck:177` branch). Any per-delivery amount, distance/timer component,
   or tip: UNKNOWN, server-side INFERRED (§6 L7).

Supplier (adjacent loop, for completeness): station-gated job (§1.3);
`DraggedToSupplyBelt` (:394) and `SupplyBox` cutable (`Enums:30`) are the only
corpus verbs retrieved. Restocking mechanics beyond that: UNKNOWN.

## 4. Data-save / persistence (client evidence; server behaviour INFERRED)

### 4.1 The DataStore surface that client/shared code exposes (CONFIRMED)

All in `…RS.Enums` (a shared module required by client scripts — it runs in
both contexts in principle; which lines execute where is UNKNOWN from search):

- `Enums:406–407` `Enums.TestDataStoreVersion = 161`,
  `Enums.InternalTestDataStoreVersion = 3`.
- :408–424 handles named (decompiler locals `dataStore`, `DataStoreService`,
  `DataStoreService2`): prod `GetDataStore("PizzaPlace1")` (:412); test
  `GetDataStore("TestDataStore" .. Enums.TestDataStoreVersion)` (:417, :424 —
  two sites, two branches); fallback `dataStore = false` (:419).
- :429 `Enums.DataStore = dataStore` (exported handle).
- Pets, separately: :430–451 `petDataStore` — prod `GetDataStore("Pets10")`
  (:434), test `GetDataStore("TesterPetsB" .. Enums.TestDataStoreVersion)`
  (:439, :446), fallback `petDataStore = false` (:441, :448), exported
  `Enums.PetDataStore = petDataStore` (:451).
- :454 `Enums.DataStoreNames = {` … contents UNKNOWN (only the opener line is
  retrievable by substring; the table spans following lines).
- Branch condition: `Enums:276`
  `Enums.IsTestPlace = game.GameId == Enums.TestGameId or game.GameId == Enums.BranchGameId`
  is CONFIRMED, and the test/prod store pairing at :411–424 almost certainly
  keys off it — INFERRED (the guard lines at :411/:420 were not surfaced).
- `GetAsync` / `SetAsync` substring searches: **0 hits** corpus-wide
  (CONFIRMED absence with `scannedBytes` proof). So no client/shared script in
  the corpus reads or writes a store directly; all key schema, load/save
  calls, retries, and BindToClose/autosave logic live in the unseen server
  scripts. The `= false` fallbacks suggest guarded/pcall'd acquisition
  (INFERRED — guard text not retrieved).

### 4.2 Save-failure and load-verdict surfaces (CONFIRMED client shapes)

- `workspace.Main.DataStoreError.OnClientEvent(text)` →
  `…MainGui.Notifications.ErrorSaving.LocalScript:5` (+ StarterGui twin). A
  server→client text notification for save failures exists; trigger/frequency
  UNKNOWN.
- `workspace.Main.GetPlayerInfo:InvokeServer()` → `isNewPlayer`
  (`ChooseJob:169`, 03 §3), stored to `_G.IsNewPlayer` (:171) after waiting on
  it (:161); dev override `_G.IsNewPlayer = Debug.Enabled and Debug.StartAsNewPlayer`
  (:38). INFERRED: server answers "no saved profile found" for first joins.
  Related: `player:FindFirstChild("IsNewPlayer")` (`ChatWindow:584`) — an
  IsNewPlayer child/value on Player instances is read client-side (creator
  UNKNOWN, presumably server on load).
- `workspace.Main.CheckForUncashedChecks:InvokeServer()` → truthy/count `v6`
  (`Catalog:157`, 03 §3/§5.2) and `…Paycheck.Paycheck:177`
  `p2 == "Paycheck" or p2 == "Uncashed Paycheck"` — uncashed-check state is
  server-remembered at least across the check's lifetime (persistence across
  sessions INFERRED, L9).

### 4.3 Saved-field candidates (client-visible mirrors; persistence labelled)

| Field (client-visible form) | Evidence | Session or persistent? |
| --- | --- | --- |
| `LocalPlayer.Moneyz.Value` (IntValue child of Player) | `Upgrade:868–869` watches `.Value` (`>= 100` Shack gate); `Catalog:595–602` `MoneyzChanged()` formats it; 291 corpus hits for `Moneyz` (mostly catalogue UI) | balance **INFERRED persistent** (spending via 03 §5.3 assumes continuity); corpus does not prove cross-session survival |
| JobsCompleted counts (`v5` table) | `WorkTool:42–43,46–49,66,892–924` (§1.3) | UNKNOWN — lifetime vs session counts indistinguishable client-side |
| Player attributes `QuickCashier` (etc. `Quick*` tiers) | `NPCDialog:23,457` `GetAttribute("QuickCashier") or 0`; tier defs `Enums:104` QuickDelivery, :124–139 QuickOven, :164–172 QuickCashier | INFERRED persistent (paid upgrades, 03 §5.3/5.4) |
| `IsNewPlayer` flag/instance | `ChooseJob:38,161–171`; `ChatWindow:584` | session-load verdict CONFIRMED; underlying "has profile" bit INFERRED persistent-by-definition |
| Pets (inventory, hats, traits, daycare) | separate `Pets10` store (`Enums:434,451`); dispatcher `GetPetInfo`/`GetAllPetsInfo`/`SetCustomHat`… (03 §2.1/§3) | INFERRED persistent in the pet store |
| House/furniture layout | `GetFurnitureMemory()` → `(v2,v3,v4)` (`EditBar:250`, 03 §5.3); placement via `UpdateProperty`/`AdjustFurnitureRotation` (03 §2.1) | INFERRED persistent; contents UNKNOWN |
| Uncashed paycheck(s) | `Paycheck:45,177`; `CheckForUncashedChecks` (03) | INFERRED persistent until cashed |
| Settings (e.g. Text-only Customers) | `Settings:231–232` label strings | UNKNOWN (not pursued; likely session/client — do not assume saved) |
| `leaderstats` | **0 hits** corpus-wide (CONFIRMED absence) | this game does not use leaderstats; balance lives on `Moneyz` (§ above) |

Not per-player save (classified separately, CONFIRMED reads):
`game.ReplicatedStorage.GlobalData.*` — `Holiday` (`ChooseJob:209`), `Season`
(`FurnitureStreaming:399`), `DoubleTime`/`DoubleTimeEndTime`/`NeonTime`
(`Backpack:297`, `DoubleTimeCountdown:65–66`, speeds `WorkTool:235–236`),
`EventPlaceInfo.PlaceId` (`ChooseJob:457`). Server-wide shared state, 58 hits;
it influences jobs/pacing but is not a saved player field.

### 4.4 Autosave triggers — honest negative

No autosave trigger is evidenced in client/shared corpus: no periodic save
call, no leaving/save hook, no interval constant surfaced (the `save…autosave`
semantic query returned only `Library:Load("Utility")` noise). INFERRED
candidates (purchase, cash-out, job completion, player-leaving, BindToClose)
are all **UNVERIFIED** — listed only as L10 test targets in §6. The one hard
fact is the failure surface (§4.2): the server can push `DataStoreError(text)`
mid-session, which proves saves are attempted during play, timing UNKNOWN.

## 5. Cross-reference to 03 (by name/path; 03 not edited)

| Name (03 location) | 04 addition/correction |
| --- | --- |
| `OrderComplete` dispatcher out (03 §2.1, `WorkTool:626`) | pipeline terminus §2.1; sibling `NofityFoodOrderComplete` inbound (sic) `FoodMenu:57`/`WorkTool:73` — same spelling both sides |
| `GivePaycheck` bidir + `CheckForUncashedChecks` (03 §3, §5.2) | §3.6/§4.2: payout terminus; `Paycheck:45,177` re-verified |
| Cooking dispatcher set `AddIngredientToPizza`/`SlicePizza`/`SliceObject`/`AssignPizzaToBox`/`AddPizzaToBackpack`/`CloseBox`/`OpenDrawer` (03 §2.1) | station predicates (§2.2): oven-open check, topping exclusion, layer ZIndex, Cutables list — none in 03 |
| `PlacePizzaSlices` (03 §3) | `PizzaToolLocal:67` is the serving-side twin of SlicePizza (INFERRED purpose) |
| `RefreshJobsCompleted` bidir (03 §3) | §1.3: coupled to `SendData("GetJobsCompleted","PlayerChannel",10)` counts table `v5` and the 5/5/5/10 gates — the *reason* it exists |
| `OrderChosen` (03 §3) | closed 4-order set `Enums:1592` (§2.1) |
| `RegisterButtonPressedNoCustomer`, `DraggingStarted` (03 §3) | §2.1/§3.3 positions in pipeline |
| `PlayerAction` sub-actions (03 §2.4) | delivery-relevant subset isolated: `DraggedToTruck :401`, `DraggedToDelivery :389`, `DraggedToOven :382`, `DraggedToSupplyBelt :394`, `GrabbedPizza`, `EnteredHouse`, `BoxOpened :458`, `PizzaPlacedInsideBox :463` — still telemetry-grade, do not fire as economy verbs (03 H11 stands) |
| `NewDough`/`NewPizza` (03 §3) | §2.2 stage positions (INFERRED) |
| `FirePlayer` (03 §2.1) + manager powers (03 §5.6) | §1.2.5 `QuitJob`/`Fire` GUI gating fragments |
| `PlayButtonPressed` (03 §2.1, "no args") | confirmed at `ChooseJob:512` as `loaded4:FireServer("PlayButtonPressed")` — zero payload args; graph `argCount:1`/`argTypes:["string"]` counts the dispatcher-name string itself |
| `GetPlayerInfo` (03 §3) | §4.2: the isNewPlayer load verdict |
| `OvenPizzaReadyAnimation` / `RefreshOrderBoard` shadow-only (03 §4) | re-confirmed 0 corpus hits this slice (`OvenPizzaReadyAnimation`, `OrderBoard` only `Enums:1596` images table) |
| SendData pattern (03 §1) | §1.2/§1.3: `ChangeJob` + `GetJobsCompleted` on `PlayerChannel` are job-system-critical and invisible to `reference_graph` remote rankings |
| Wage/Tip/Salary absence (03 §5.8) | stands; §3.6 adds: no delivery payout verb of any name surfaced |

New names first seen in this slice (not in 03): `DataStoreError` (inbound,
§4.2), `ChooseJobAgain` (inbound, §1.2.1), `TruckLassoEnabled` (inbound, §3.3),
`PlayerEnteredHouse` (inbound, §3.5), `GetJobsCompleted` / `ChangeJob`
(SendData, §1.2–1.3).

## 6. LIVE-ONLY handoff — active-probe behaviours (DO NOT RUN in this slice)

Each item: exact steps on an expendable account with a fresh loader attach,
then the observable that decides it. "Shadow-capture first" = record the legit
client call before mutating one field (03 §6 convention).

- **L1 — Station auto-assign + gate refusal.** Fresh account, 0 completions:
  touch the Pizza Boxer station in WorkTool's :890/:910/:916 flows. Observe:
  team/job becomes Pizza Boxer (SendData ChangeJob) but the gated feature
  behind `v5["Pizza Boxer"] < 5` refuses/opens differently. Repeat after
  exactly 5 boxer completions (legit loop). Decides §1.3's reading.
- **L2 — `GetJobsCompleted` arg `10`.** Shadow-capture
  `SendData("GetJobsCompleted","PlayerChannel",10)` at `WorkTool:42` on two
  accounts (fresh + veteran). Observe return table shape/values and whether
  `10` echoed/validated. Decides arg semantics + count persistence (§4.3).
- **L3 — Tool-equip job switch.** While On Break, equip `PizzaTool` (no station
  touch). Observe job/team → Delivery and `RefreshJobsCompleted:FireServer()`
  firing (`PizzaToolLocal:24,73`). Decides §1.2.3 trigger.
- **L4 — Oven timing.** Put dough in an open oven (`WorkTool:381/:1073`
  predicates); time (a) load→`OvenPizzaReadyAnimation` inbound, (b) bar fill
  on `Ovens.Oven[n].Door.Meter.SurfaceGui.ProgressBar.Bar`. Repeat with
  Quick Oven I/II/III owned. Observe exact durations and % deltas vs
  `Enums:127,133,139` (15/50/80%). Decides §2.2 timer claims.
- **L5 — Topping exclusion server verdict.** Legit UI: add Pepperoni, then try
  Sausage on the same pizza (client rule `WorkTool:1218–1219`). Then (shadow
  replay) fire `AddIngredientToPizza(target,"Sausage")` directly. Observe
  whether server rejects the bypass or accepts. Decides client-vs-server rule.
- **L6 — OrderComplete spoof boundary.** Replay dispatcher
  `OrderComplete(<pizza>, <orderRef>, <boxParent>)` (shape `WorkTool:626`)
  without the make-pizza chain; capture inbound `NofityFoodOrderComplete` /
  `RefreshOrderBoard` and Moneyz delta. (Same family as 03 H9 — run once,
  jointly.) Falsifier: credit without work → critical.
- **L7 — Delivery payout anatomy.** Complete one legit delivery end-to-end
  (box → backpack → vehicle → house entry). Record: every outbound/inbound
  remote, `Moneyz.Value` delta at completion vs at next `GivePaycheck`,
  amount. Repeat to a second house (near/far) and with/without truck lasso.
  Decides §3.5–3.6 (distance/timer/tip components, accrual timing).
- **L8 — TruckLassoEnabled semantics.** With pizza aboard, lasso/unlasso the
  truck; shadow-capture `TruckLassoEnabled(p, instance, instance2, p2)`
  (`VehicleCamera:26`) args each time. Observe polarity + what instances ride.
- **L9 — Persistence diff (the save test).** On expendable account: record
  Moneyz, JobsCompleted counts (via L2 shape), `QuickCashier`/`QuickOven`
  attributes, pet inventory, uncashed-check state. Earn/spend/complete jobs,
  cash out, leave, rejoin same account in a new server. Diff every field.
  Decides every INFERRED-persistent row in §4.3.
- **L10 — Autosave trigger hunt.** Make a visible change (earn coins), then
  leave at t+5s vs idle 3 min vs cash-out-then-leave variants; rejoin and diff
  (reuse L9 snapshot). Observe which trigger (if any) is required for the
  change to survive. Decides §4.4.
- **L11 — `GetPlayerInfo` verdict.** Fresh account vs veteran account:
  capture `GetPlayerInfo:InvokeServer()` result (`ChooseJob:169`) and
  `IsNewPlayer` child presence (`ChatWindow:584`). Decides §4.2 load meaning.
- **L12 — Supplier gate + restock loop.** Fresh account touch supplier station
  (`WorkTool:922–924`); observe refusal surface at `<10`. Then shadow-capture
  the full legit restock loop (supply belt/box verbs). Decides §1.4 Supplier.
- **L13 — Manager grant + FirePlayer authority.** As non-manager fire
  `FirePlayer(<other>)` (03 H12 shape); observe target job. Separately observe
  how Manager is obtained in a public server (roster/`ManagerTeleport`
  `Enums:1074`). Decides §1.2.5.
- **L14 — `ChooseJobAgain` push.** After choosing a job, have a manager/second
  client context (or server event) trigger re-choice; observe whether the
  Chooser reopens (`ChooseJob:566` empty handler — is the real body in
  LocalMain?). Decides §1.2.1.
- **L15 — House-entry delivery link.** Carry boxed pizza into a customer's
  house: capture `EnteredHouse` out (`FurnitureStreaming:363`) and inbound
  `PlayerEnteredHouse(p,p2)` (:495) argument values, correlated with L7's
  payout timing. Decides §3.5's INFERRED link.

## 7. Confidence limits

- **Line-search only.** `scripts_search_corpus` returns matching lines, not
  file context: guard lines around `Enums:411–424` (test/prod branch),
  `Enums:454+` (`DataStoreNames` contents), `Enums:751+` (`CustomerStates`
  contents), and WorkTool predicates around the `changeJob` sites were not
  retrievable — every such claim is labelled INFERRED/UNKNOWN above.
- **Graph cap + duplicates:** `reference_graph` covers 500/982 scripts (03 §7)
  and nil-parented/Backpack copies inflate counts (e.g. `RefreshJobsCompleted`
  15 hits = ~3 distinct scripts). Single-site cooking remotes (limit ≥ hits,
  `truncated:false`) are unaffected.
- **Semantic noise:** "oven bake pizza cooking timer ready" and
  "save player data load profile autosave" returned near-zero relevant hits —
  timers/autosave are server-side or in LocalMain bytecode (06 D10); absence
  claims for them are bounded to client/shared source text.
- **Shared-module ambiguity:** `Enums` lives in ReplicatedStorage and is
  required by both sides; `GetDataStore` lines prove the handles/stores exist
  but not where they are exercised. Prod-vs-test selection is INFERRED from
  `IsTestPlace` (`Enums:276`), not observed.
- **SendData opacity:** `ChangeJob`/`GetJobsCompleted` return/ack semantics are
  defined in the Network module (03 §1) and server handlers — client text
  shows only the call and the table use.
- **`WorkTool` is a decompile:** local names (`v5`, `_`, `loaded4`) are
  decompiler artefacts; line numbers match the corpus (06 D4-style agreement
  for sibling scripts), but branch groupings between distant hits are
  reconstructed, not read.

## MCP Interview

Focus per brief: cross-slice correlation cost and save-data inference limits.
Repros are against the stale 140-surface harness, server-side corpus tools
only; no live client, no Frost in this slice.

### Bugs

- **Content search cannot search paths — silently.** Repro:
  `scripts_search_corpus{query:"PizzaToolLocal"}` → `totalHits: 0`, although
  dozens of corpus paths contain that name (`…Supplies.PizzaTool.PizzaToolLocal`,
  `[nil]…PizzaToolLocal`). A path query returns a confident zero that reads as
  "no such script". Expected: `path:` filter or a caveat naming that search is
  content-only. Actual: nothing distinguishes "absent" from "wrong axis".
  Owning surface: `scripts_search_corpus` (`src/multi/` corpus search).
- **Duplicate copies flood every result set.** Repro: this slice's
  `LocalPlayer:WaitForChild` probe (limit 30) returned 30 hits, **all**
  nil-parented `Backpack.Shortcut`/`PresentCamera`/`Paint Bucket` duplicates
  for `PlayerGui` — zero data-field hits, response spent. Same tax on
  `Cashier` (37 hits: PlayerGui+StarterGui twins) and `RefreshJobsCompleted`
  (15 hits ≈ 3 scripts). Sibling slices already proposed dedup (03 §7, 06);
  this slice paid it again on ~40 queries. Expected: distinct-script
  collapsing (path-normalised) in substring mode. Owning code: corpus search.
- **Shared/server-context code is indistinguishable from client code.** Repro:
  the entire DataStore surface lives in `…RS.Enums:406–454`
  (`GetDataStore("PizzaPlace1")`, `Enums.DataStore = …`). Search returns these
  lines with no `IsServer`/context tagging, and no corpus-read to see the
  guards — so "client code opens a DataStore" (impossible) vs "shared module
  opens it server-side" (certain) cannot be separated from tool output alone.
  Cost: §4's central boundary had to be labelled INFERRED. Owning surface:
  corpus indexing (no run-context metadata per line/script).
- **`SendData` job verbs are invisible to the graph economy.** Repro:
  `reference_graph{action:"script", path:"…WorkTool"}` lists `loaded4`
  FireServer sites and `PlayerAction` sites but `ChangeJob`/`GetJobsCompleted`
  (SendData, `WorkTool:42,105`) appear nowhere; `dead_remotes` likewise cannot
  see them. The two most important job-system verbs exist only as corpus
  substrings. (03 proposed a `dispatch` graph action; this slice is further
  evidence: SendData needs its own channel-aware view.)
- **No context window around hits.** Getting WorkTool's gate logic required
  five separate fragment probes (`Pizza Boxer`, `Supplier`, `GetJobsCompleted`,
  `changeJob`, `Difficulty`) and still left predicates (`:890` Logo check vs
  :910/:916 bare checks) unorderable. A ±5-line context option would replace
  most of that (03/06 proposed `scripts_corpus_read`; re-evidenced here).

### Inconsistencies

- Three job-roster surfaces disagree in membership: PlayerList fallback
  (7 incl. Manager/On Break, `PlayerList:40`), ChooseJob difficulty table
  (5, `ChooseJob:299–303`), ChooseJob list itself (adds `House`, :369).
  No surface states the union or why House/Manager differ — correlation cost
  paid by hand in §1.1.
- `changeJob` gating shape varies by site: Pizza Boxer gates at :892 include
  `part:FindFirstChild("Logo")`, :912/:918 don't; Supplier gates at :924 after
  the call at :922, Boxer calls at :910 then checks at :912. Either the sites
  guard different features or the decompile reordered blocks — unresolvable
  without file reads (L1).
- `Supplier = 1` exists in two Enums tables (:1730 and :2135) alongside
  `["Pizza Boxer"] = 106`; numeric-id tables overlap without labels in search
  output. A constants-mode probe grouped by table would help (see Proposed).
- 06 (Frost) found `GivePaycheck` listeners live; our corpus shows the handler
  at `Paycheck:278`. Consistent — but 06's account/job differ, so line-level
  agreement is the only join available; there is still no cross-track id
  (00/03/06 all hit this).

### Missing

- **Corpus read/list (the recurring blocker).** Every sibling slice needs it;
  this slice's cost: ~40 line-probes to reconstruct `WorkTool` (1,200+ lines),
  `Enums:406–454`, `Enums:751+`, `ChooseJob:160–213` — and three of those
  reconstructions remain INFERRED for want of ±10 lines. (`scripts_corpus_read`
  proposed in 03/06; still the top ask.)
- **Save-data inference tooling.** Nothing on the 140 surface answers "which
  client-visible fields are server-persisted?" — no DataStore-name extractor,
  no GetPlayerInfo-style invoke inventory, no per-field persistence evidence.
  §4's table is hand-built from 12 probes and every persistence label except
  the store names is INFERRED. L9/L10 (live diff) are the only deciders, and
  they need a snapshot tool that doesn't exist here.
- **Cross-slice correlation primitive.** Joining 03's remote names to 04's
  systems cost: re-running ~15 of 03's per-name searches (OrderComplete,
  SlicePizza, …) because 03's doc cites lines but the tools offer no
  "show me everything about remote X across slices" view — no per-remote
  dossier combining graph call sites + corpus snippets + shadow schema.
  `reference_graph{action:"remote"}` misses dispatcher/SendData names (above),
  so even that partial view is unavailable for half the economy.
- **Path-scoped search.** "Only WorkTool" or "only Enums" filtering would have
  halved this slice's probes; every query scans all 4,694,347 B and returns
  StarterGui/nil twins (06 proposed `pathPrefix`; re-evidenced).
- **Constants-mode grouping.** `mode:"constants"` exists but was not useful
  here for table-shaped data (`OrderNameToIndex`, `DataStoreNames`,
  `CustomerStates` contents are line fragments, not string constants).

### Wishlist

- `scripts_corpus_read{placeId, path, offset?, limit?}` and
  `scripts_corpus_list{placeId, pathPrefix?}` (03/06 proposals; this slice is
  the third independent payment of their absence).
- Search hits with ±N context lines and distinct-script collapsing.
- `reference_graph{action:"dispatch"}` including `SendData("Name","Channel",…)`
  with channel + arg shape (03 proposal, extended to SendData channels).
- A `remote_dossier{name}` one-call join: graph sites + corpus snippets +
  shadow schema + doc cross-refs, so slice N+1 doesn't re-probe slice N.
- Run-context tagging (client/shared/server-guarded) in corpus metadata.

### Proposed tools

- `scripts_corpus_read` / `scripts_corpus_list` — as specified in 03 §Proposed
  and 06 §Proposed (server-side over `src/multi/` corpus index). Re-proposed
  unchanged: this slice's §2.2/§4.1 INFERRED labels are precisely the lines a
  read would settle.
- `reference_graph{action:"dispatch", name?}` — parse
  `loadedN:Fire/InvokeServer("Name",…)` **and**
  `loadedN:SendData("Name","Channel",…)`; return name → sites/channels/args.
  Owning file: `src/analyze/referenceGraph.ts` (03's proposal, SendData added).
- `datastore_surface{placeId}` — server-side static extractor over the corpus:
  `GetDataStore(<literal>)` names + test/prod companions, `*DataStoreError`
  inbound remotes, `GetPlayerInfo`-shaped load-verdict invokes, and
  `Moneyz`/attribute candidates — emitted as *candidates* with an explicit
  "persistence unproven without live diff" caveat. Owning file: `src/tools.ts`
  over `src/multi/` corpus. This converts §4 from a hand-built table into one
  call, while honestly keeping persistence INFERRED.
- `players_snapshot` field extension (this tree's Epic-1 tool, absent on the
  140 harness): include per-player `Moneyz`, replicated attributes
  (`Quick*`…), and custom Value children in its field set, so L9's diff is
  two snapshots instead of ad-hoc reads. Owning file: `src/tools.ts` /
  loader `players_snapshot` handler.

### Context economy

- Every `scripts_search_corpus` call scans 4,694,347 B server-side and the
  response carries PlayerGui+StarterGui twins for GUI scripts (≈2× tokens for
  zero information) plus nil-parented floods (above). Batching 6 queries per
  `execute` (as here) amortises round-trips but not result duplication.
- `reference_graph{action:"script"}` for `WorkTool` returned a multi-KB call
  list that had to be truncated at consumption time (7,000 chars used of a
  larger payload); a `remoteNames`-only projection would serve catalogue
  questions at ~10% of that. (ChooseJob's same call was tiny — the variance is
  the problem.)
- Semantic mode spent context on junk (`TimerEnum` error strings for an oven
  query; `Library:Load("Utility")` for autosave). Substring + `totalHits: 0`
  proofs (`GetAsync`, `SetAsync`, `leaderstats`, `OvenPizzaReadyAnimation`)
  were the highest-value economy tool in this slice: four one-line answers
  that bounded §2–§4.
- What worked: per-name substring searches with `limit` ≥ expected hits
  (`truncated:false` certifies completeness in one field), and
  `reference_graph{action:"script"}` on `ChooseJob` (requires list in one
  call, §1.2.1).

### Worked well

- Single-site remotes are perfectly served: `AddIngredientToPizza`,
  `SlicePizza`, `NewDough`, `DraggedToTruck` each returned exactly 1 hit with
  the verbatim call — the corpus snippet *is* the schema (03 §4's point,
  re-confirmed).
- The whole DataStore surface fell out of three probes (`DataStore`,
  `TestDataStore`/`petDataStore`, `Enums.DataStore`) because store names are
  literals in shared code — the one save topic the corpus settles cleanly.
- Honest zeroes: `GetAsync`/`SetAsync`/`leaderstats`/`Trade`-class absences
  carry `scannedBytes` proof, letting §4 state negatives without hedging.
- `totalHits` on duplicate-heavy names (`Moneyz` 291) correctly signalled
  "UI catalogue, not a field inventory" before I spent more probes there.
- Cross-slice stability: every 03 line citation re-checked here
  (`WorkTool:626`, `Paycheck:256/278`, `FoodMenu:24`) matched exactly —
  corpus line numbers are a reliable join key across slices even without a
  dossier tool (06 D3/D4 found the same on the Frost track).
