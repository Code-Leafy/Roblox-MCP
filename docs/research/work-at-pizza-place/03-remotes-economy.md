# Work at a Pizza Place — remotes & economy (corpus + stored profile only)

Cell: `roblox-mcp--5xvyr-mxxc6bvbfu3` · Epic: `roblox-mcp--5xvyr-mxxc6btdvci` ·
Worker: WildLake (`subq-savant-1.4-free`) · Coordinator: WiseWolf

**Scope honoured:** stored profile + harvested corpus only, server-side tools on
the stale 140-tool harness surface. **No remote was fired, no client was
attached to, no re-harvest, teleport or mutation was performed, and Frost was
not used.** Every schema below is static (call-site text) except §4, which is
recorded shadow traffic from earlier sessions.

Path abbreviations in tables: `…PlayerGui…` =
`game.Players.asdasfdgfh44.PlayerGui.`, `…RS…` = `game.ReplicatedStorage.`,
`[nil]…` = a `[nil-parented]` per-player character/Backpack copy (the same
script decompiled once per player in the corpus — counts using them are
inflated, noted where relevant). Where a `…PlayerGui…` script also exists under
`game.StarterGui.…`, only the PlayerGui copy is cited.

## 0. Sources, tool paths, and a correction to the brief premise

Bootstrap §§6–7 (`00-bootstrap.md`) are the provenance record: place `192800`,
profile captured `2026-12-21T16:56:05.369Z` (956 scripts, **116 remotes**,
74 URLs, 15,394 constants), corpus 981 files / 4,692,827 bytes on the harness
primary's state dir (not this worktree), `reference_graph` capped at 500
scripts. This slice re-queried that stored data; it did not re-harvest.

| Tool (140-surface) | Path used | Result |
| --- | --- | --- |
| `game_brief{placeId:192800}` | server-side over stored profile | 116 remotes; top graph remotes `ChangeFace` 50, `Clicked` 48, `AnimationStopped` 42, `PlayerAction` 22, `AnimationStarted` 21 |
| `game_profile{action:"get"}` | server-side | `inventories.remotes` = 116 **bare strings** (no class/path/direction per entry); services/tags/gui inventories empty |
| `dead_remotes{placeId:192800}` | server-side | `total 116, dead 112, referenced 4, seenInTraffic 0, trafficChecked true` — see §7: the flag is mostly wrong for this place |
| `reference_graph{action:"summary"}` | server-side over corpus | 500 scripts (cap), 433 calls, **87 distinct remote names**, 1,026 requires, 98 local-callee calls excluded |
| `reference_graph{action:"remote"\|"script"}` | server-side | per-name counts/call sites used throughout §2–§3 |
| `scripts_search_corpus{query,placeId:192800,mode:"substring"}` | server-side | per-name scan of all 116 profile strings + economy/service terms (§2, §5) |
| `remote_schema{}`, `remote_template{}`, `remote_shadow_query{}` | server-side over RemoteShadowStore | **returned data** — see correction below and §4 |
| anything needing a live client (`remote_list`, `remote_fire`, spy start, …) | — | **not called** (brief: no firing; bootstrap client is gone/offline post-ban) |

**Correction to the brief premise (“no live traffic captured post-ban —
shadow/spy live data absent”).** That is true *for the bootstrap harvest
session* (no shadow drain was run then, and the account was banned mid-window),
but the server-side shadow store behind this harness is **not empty**: it holds
**73 events for 3 remotes** from clients `Solara#5565` and `Frost#5828`
(neither is the bootstrap `Frost#9451`), with no timestamps (`lastSeenMs: null`
in templates). So §4 schemas exist — but only for 3 inbound remotes, from
other executors/sessions, and they cannot be treated as this place-session's
traffic. `dead_remotes` reports `seenInTraffic: 0` — correct for this profile,
since none of those 3 remotes' last segments is in the 116 inventory (§7).

### Headline counts

Profile-inventory partition (all 116 strings classified; verified disjoint and
exhaustive):

- **CONFIRMED call site: 62** — 57 Network-dispatcher names (§2.1) + 3 direct
  instance names (`Petting`, `DialogueRemote`, `ChairRemote`) + 2 Network-internal
  infra names (`Remote`, `ResponseRemote`, server-side `FireClient` sites).
- **INFERRED only: 4** profile strings — 3 plausible remote/action names with no
  visible remote-method call (`BanPlayer`, `PlayingMode`, `RemoteControl`) +
  lowercase `chairRemote`, the local-variable alias string for the confirmed
  `ChairRemote` instance (not a separate remote; §2.3).
- **Not remotes (reclassified “dead”): 50** — 26 sub-action/argument strings on
  a parent remote (§2.4) + 24 non-remote constants/API names/UI strings (§2.5).

Tool-flagged dead is 112/116; only `Petting`, `Remote`, `RemoteEvent`,
`ResponseRemote` escape the flag, by bare-name overlap with graph names
(`RemoteEvent` itself has 0 graph calls — the overlap logic is substring-level,
§7). On top of the profile catalogue, §3 catalogues ~45 **direct instance**
remote entries (graph/corpus-visible, mostly *absent* from the profile list),
including 3 inbound-only remotes known only from shadow traffic.

## 1. The three call patterns (why the graph and the profile disagree)

1. **Direct instance remotes.** `workspace.Main.X:FireServer/InvokeServer(…)`,
   `workspace.GameService.…`, `workspace.TutorialService.…`,
   `workspace.PetService.…`, `workspace.Animation.…`, `script.Parent.…`.
   The reference graph extracts these (callee last segment = remote name).
2. **Network dispatcher (the dominant economy pattern).** Per script,
   `local loadedN = Library:Load("Network")` (decompiler-assigned local name;
   e.g. `…Gui.Upgrade.Upgrade:21 loaded6`, `…ChooseJob.ChooseJob:12 loaded4`),
   then `loadedN:FireServer("Name", args…)` / `loadedN:InvokeServer("Name", args…)`.
   `…LibraryFolder.Network:697` defines `function Network.InvokeServer(_, p, …)`
   which looks the name up in a handler registry (`GetEventHandler(name)`,
   `Network:269`; `AddReference`/`BindEvents` at `Network:367/346`) and errors
   `"'%s' is not a valid RemoteFunction"` (`Network:701`) for unknown names.
   So each dispatcher string **is** an individual RemoteEvent/RemoteFunction
   registered by name; the wire args are those *after* the name string. The
   graph excludes all of these as “local callee” calls (98 excluded sites:
   `Network, loaded…loaded6, object, reportGlitch`) — this single exclusion is
   what makes `dead_remotes` flag the whole economy vocabulary dead.
   A sibling API, `loaded:SendData("Name", "Channel", target, …)`
   (222 corpus hits for `SendData`; e.g.
   `[nil].B5.PizzaToolLocal:24 SendData("ChangeJob","PlayerChannel",nil,"Delivery")`),
   routes by channel through the same module (`Network:530–556`
   `eventHandler.Remote:FireClient(player, …)` server-side).
3. **Sub-action remotes.** One RemoteEvent carries a string sub-action as
   arg 1: `workspace.TutorialService.PlayerAction:FireServer("<action>", …)`
   (22 graph calls), `workspace.Dialog:FireServer("<action>", …)`,
   `workspace.PetService.Petting:FireServer("<action>", …)`,
   `workspace.Main.SetDev*Mode:FireServer("<enum>")`,
   `workspace.PetService.FeedPet:FireServer("<food>")`. The profile harvester
   promotes these argument strings into its “remotes” inventory (§2.4).

There are **no server scripts in the corpus** (profile scripts are
ReplicatedStorage 522 / Players 215 / StarterGui 99 / nil-parented character
copies): every server-side handler, price table and validation rule behind
these remotes is unseen. Direction “out” below means client→server
(`FireServer`/`InvokeServer` at a client call site); server handlers are
inferred, never observed.

## 2. Profile catalogue — all 116 names, classified

Evidence = best corpus hit (`scripts_search_corpus` substring, limit 8, first
remote-context snippet). `totalHits` is corpus-wide for that string and is
noise-dominated for common words (flagged in §2.5); it is not a call count.

### 2.1 CONFIRMED — Network-dispatcher names (57)

Wire form: `loadedN:FireServer/InvokeServer("<Name>", …)` where `loadedN` is
that script's `Library:Load("Network")` local. Instance path on the server
side is **not** proven by corpus text (registry lookup, §1) — do not assume
`workspace.Main.<Name>` for these without a live instance read (none was taken).

| Name | Method | Args after name (static text) | Evidence |
| --- | --- | --- | --- |
| AddIngredientToPizza | FireServer | `target, name` | `…PlayerGui.WorkTool:338` |
| AddPizzaToBackpack | FireServer | `part.Parent` | `…PlayerGui.WorkTool:785` |
| AdjustFurnitureRotation | FireServer | `v, v7` | `…RS.EditBar.RotateMode:98` |
| AssignPizzaToBox | FireServer | `v11/target, nil-or-box` (3 sites) | `…PlayerGui.WorkTool:1114,1124,1138` |
| BuyCatalogItem | InvokeServer | `AssetId, qty` (bool result branched on) | `…Gui.Mailboxes.Mailboxes:72`; `…GuiTop.Catalog.Catalog:529` |
| BuyCoinBundle | InvokeServer | `name` | `…GuiTop.BundlePurchasePrompt.BundlePurchasePrompt:143` |
| BuyHouseUpgradeWithCoins | InvokeServer | `v7.Id, v4` (bool result branched on) | `…Gui.Upgrade.Upgrade:173` |
| ChestOpened | FireServer | `p2` | `…PlayerScripts.CornMazeChest:29` |
| ClearErrors | InvokeServer | `BuildVersion.Text, v` | `…RS.LibraryFolder.ErrorLoggerLocalV2:113` |
| ClientErrorOccured | FireServer | `p, p2` | `…RS.LibraryFolder.ErrorLoggerLocalV2:64` |
| CloseBox | FireServer | `part` | `…PlayerGui.WorkTool:772` |
| CreateVehicleModel | InvokeServer | `v.AssetId` | `…TopScreenGui.VehiclePlacement.VehiclePlacement:52` |
| DotAnimEnabled | FireServer | `false` (1 of 7 sites) | `…MainGui.Menu.ChatWindow.ChatWindow:405` |
| EmotePlayed | FireServer | `data.Name` | `…MainGui.Menu.Emotions.Emotions:140` |
| EquipMailbox | FireServer | `itemsInCategory.AssetId` | `…Gui.Mailboxes.Mailboxes:78` |
| FetchErrors | FireServer | `BuildVersion.Text, v, p` | `…RS.LibraryFolder.ErrorLoggerLocalV2:37` |
| FirePlayer | FireServer | `current_Player.Value` (Player instance) | `…Gui.ManagerPowers.LocalManagerPowers:74` |
| GetAllPetsInfo | InvokeServer | — | `…MainGui.Menu.Pet.PetPanel.PetPanel:581` |
| GetCornMazeChests | InvokeServer | — | `…PlayerScripts.CornMazeChest:16` |
| GetExploiterList | InvokeServer | — | `…MainGui.Menu.ExploitList.ExploiterList:30` |
| GetFurnitureMemory | InvokeServer | — (returns `v2, v3, v4`) | `…Gui.EditBar.EditBar:250` |
| GetPatternInfo | InvokeServer | `v4` | `…GuiTop.AssetPicker.AssetPicker:508` |
| GetPetInfo | InvokeServer | — | `…MainGui.Menu.Pet.PetPanel.PetPanel:576` |
| GotTrophy | FireServer | — | `…RS.DialogTrees.RatDialogTree.GiveTrohpy.Function:9` |
| GrabNearbyObject | FireServer | — | `…MainGui.Menu.Emotions.Emotions:112` |
| GubbyGrow / GubbyShrink | FireServer | — | `…MainGui.Menu.Emotions.Emotions:104 / :108` |
| HideFriendJoiner | FireServer | — | `…RS.FriendJoiner:99` |
| JoinServerInstance | FireServer | `v2.value.ServerInstance` | `…MainGui.Menu.ExploitList.ExploiterList:49` |
| LetGoOfObject | FireServer | — | `…TopScreenGui.Stop.Stop:44` |
| LoginStreakClaimed | FireServer | — | `…GuiTop.LoginStreak.LoginStreak:75` |
| OnBundleWindowClosed | FireServer | — | `…GuiTop.BundlePurchasePrompt.BundlePurchasePrompt:185` |
| OpenDrawer | FireServer | — | `…PlayerGui.WorkTool:749` |
| OrderComplete | FireServer | `v4, v13, part.Parent` | `…PlayerGui.WorkTool:626` |
| PlayButtonPressed | FireServer | — | `…ChooseJob.ChooseJob.ChooseJob:512` |
| PlushiePromoClosed | FireServer | — | `…Gui.PlushiePromo.PlushiePromo:62` |
| Poop | FireServer | — | `…MainGui.Menu.Emotions.Emotions:116` |
| RedeemCode | FireServer | `code.Text` (string) | `…Gui.PlushiePromo.PlushiePromo:35` |
| RemoveSeatWeld | FireServer | `instance` | `…PlayerScripts.VehicleLocal:156` |
| RequestAttributeChange | FireServer | `fullName, p3` (callee `object`, local) | `…RS.InGameExplorer_Shared.InGameExplorerShared:378` |
| RequestPropertyChange | FireServer | `fullName, p3` (callee `object`, local) | `…RS.InGameExplorer_Shared.InGameExplorerShared:380` |
| RevealPetTrait | FireServer | — | `…MainGui.Menu.Pet.PetPanel.PetPanel:229` |
| SearchPublicAssets | InvokeServer | `v6, searchBox.Text, v9, v8` (returns `v7, v8`) | `…GuiTop.AssetPicker.AssetPicker:382` |
| SelectCar | InvokeServer | `tonumber(p.AssetId)` | `…MainGui.Menu.Inventory.Inventory:402` |
| SetLegacyPattern | FireServer | `v4, p` | `…GuiTop.AssetPicker.AssetPicker:161` |
| ShowFriendJoiner | FireServer | `p` | `…RS.FriendJoiner:17` |
| ShowHidePet | FireServer | `i, not v14.Active` | `…MainGui.Menu.Pet.PetPanel.PetPanel:498` |
| SliceObject | FireServer | `part` | `…PlayerGui.WorkTool:795` |
| SlicePizza | FireServer | `part, waitForServerCopy` | `…PlayerGui.WorkTool:720` |
| SpawnVehicle | InvokeServer | `v.AssetId, v.Name, v3:GetPivot()` | `…TopScreenGui.VehiclePlacement.VehiclePlacement:38` |
| StartLicking / StopLicking | FireServer | — | `…Emotions:100` / `…TopScreenGui.Stop.Stop:41` |
| TeleportToRandomServerInstance | FireServer | `v` | `…Gui.JoinFriends.JoinFriendHandler:55` |
| TeleportToServerInstance | FireServer | `p2, p` | `…Gui.JoinFriends.JoinFriendHandler:40` |
| UpdatePattern | FireServer | `v4, "TextureColor", backgroundColor` | `…GuiTop.AssetPicker.AssetPicker:132` |
| UpdatePetDaycareStates | FireServer | `states` | `…MainGui.Menu.Pet.PetPanel.PetPanel:566` |
| UpdateProperty | FireServer | `v, "CFrame", localCopy.CFrame` | `…PlayerGui.WorkTool:370` |

All 57 are flagged **dead** by `dead_remotes` (graph has 0 calls for each) —
every one is a false flag caused by the local-callee exclusion (§1/§7).

### 2.2 CONFIRMED — direct / inbound-by-variable / Network-infra (5)

| Name | Direction/method | Schema (static) | Evidence |
| --- | --- | --- | --- |
| Petting | out, `workspace.PetService.Petting:FireServer` (graph 8 calls) | `(string, expr)`: sub-actions `"Cancel",bool` / `"Start",nil` / `"Petting",total` | `…Pet.PetPanel.PetPanel:605,657` |
| DialogueRemote | in, `OnClientEvent:Connect` on a fetched variable | handler `OnEvent` (args unseen) | `…PlayerGui.DialogueUI.DialogueHandler:375` |
| ChairRemote | bidir: out `chairRemote:FireServer("Cycle")`; in `chairRemote.OnClientEvent:Connect(handler)` | out `("Cycle")` (sub-action string, no further args); in handler `(p, assemblyLinearVelocity, assemblyAngularVelocity, duration)` — massage-chair motion replication (assembly velocities + duration) | fetched as `local chairRemote = v3:WaitForChild("ChairRemote")`, `…RS.MainModule.Seats.Massage Chair.MassageChairClient:28`; out `:219`; in `:250`. Lowercase `chairRemote` is that local variable, not a separate remote or case artefact |
| Remote | infra, `eventHandler.Remote:FireClient/FireServer` inside Network module (graph 6) | `(player?, …)` / `(expr [,expr])` — server-side multiplexor, **not a client-fireable economy remote** | `…RS.LibraryFolder.Network:536,556,599,683,693,717` |
| ResponseRemote | infra, `v5.ResponseRemote:FireClient` inside Network (graph 2) | `(instance, p4, true, …)` / `(instance, p4, false)` — InvokeServer reply path | `…RS.LibraryFolder.Network:313,326` |

### 2.3 INFERRED only (4 profile strings) — no visible remote-method call in sampled hits

| Name | Best evidence | Why only inferred |
| --- | --- | --- |
| BanPlayer | `"BanPlayer",` string in a list, `…ExploitList.ExploiterList:41` (6 hits) | Actual wire action found is `SendData("BanPlayerFromHouse","HouseChannel",nil,p3)` (`…Prompts.BanList.BanList:72`; `UnbanPlayerFromHouse` :68). Standalone `BanPlayer` remote: unproven |
| chairRemote | lowercase profile string; corpus shows it is the local variable holding the `ChairRemote` instance (`…MassageChairClient:28,219,250`, §2.2) | Alias string of the CONFIRMED `ChairRemote` remote — not a separate remote. Counted in this bucket only so the 116-string partition sums (distinct inferred actions = `BanPlayer`/`PlayingMode`/`RemoteControl` = 3) |
| PlayingMode | `and InvokeServer("PlayingMode")`, `…RS.MainModule.Gear.Rockin' Pink Guitar.LocalScript:119` | Method + name string visible, callee prefix not in snippet; dispatcher membership inferred |
| RemoteControl | `Tool:WaitForChild("RemoteControl")`, `…RS.MainModule.Gear.ROBLOX Skateboard.LocalScript:9` | Tool child fetched; class (remote vs tool object) and any call unproven |

### 2.4 Not remotes — sub-action / argument strings (26)

These are arg-1 (or arg-enum) values on a §3 parent remote. Firing a remote
*engines* codename of this name on its own is meaningless; the parent+string
pair is the wire unit.

- On `workspace.TutorialService.PlayerAction` (out): `BoxOpened`
  (`WorkTool:458`), `ClosedBox` (`WorkTool:777`), `DraggedToConvayer` (sic,
  `WorkTool:380`), `DraggedToDelivery` (`:389`), `DraggedToOven` (`:382`,
  arg2 = `target.Parent`), `DraggedToSupplyBelt` (`:394`), `DraggedToTable`
  (`:378`), `DraggedToTruck` (`:401`), `EnteredHouse`
  (`…PlayerScripts.FurnitureStreaming:363`), `GrabbedPizza`
  (`[nil].B5.PizzaToolLocal:18`), `InventoryOpened` (`…Inventory:827`),
  `PizzaPlacedInsideBox` (`WorkTool:463`, arg2 = target instance),
  `RadialMenuOpened` (`…PlayerScripts.Gamepad:41`).
- On `workspace.Dialog` (out): `ClickedBubble` (`…NPCDialog:56`), `EndConversation`
  (`:71`), `ResponseSelected` (`:384`, arg2 = `v4[p]` index/value).
- On `workspace.PetService.Petting` (out): `Cancel`, `Start` (§2.2).
- Enum args: `Follow` / `Scriptable` / `UserChoice` on
  `workspace.Main.SetDevComputerCameraMode` / `SetDevTouchMovementMode`
  (`[nil].Backpack.DeliveryBike.BikeScript:578–688`).
- Argument values on pet remotes: `Cheese`, `Medicine`, `Pepperoni`, `Sausage`
  are `FeedPet` food names (`…PetPanel:1058–1061`) and also GUI button names
  (`buttons:WaitForChild("Cheese")` `:73`); `No Hat` is a `SetCustomHat` hat
  name (`:946`, default `860395229`).

### 2.5 Not remotes — non-remote constants / API names (24)

| Group | Names | Evidence sketch |
| --- | --- | --- |
| Network error-format strings (5) | `'%s' is not a valid RemoteEvent`, `'%s' is not a valid RemoteFunction`, `Tried to bind callback to non-existing RemoteEvent %q`, `…RemoteFunction %q`, `Tried to bind multiple callbacks to the same RemoteFunction (%s)` | `…LibraryFolder.Network:524, 701, 272, 296, 300` (`error((…):format(name))`) |
| Network API / class words (6) | `BindableEvent`, `BindableEvents`, `RemoteEvent`, `GetBindableEvent`, `GetRemoteEvent`, `GetRemoteFunction` | `Network:21` local var; `Network:330/334/338` function definitions; `IsA("RemoteEvent")` checks |
| Substring false positives of common words (3) | `Button1Click` (431 hits — `MouseButton1Click`), `Click` (912 hits — `Clicked`, `ClickDetector`…), `Cycle` (100 hits — `WalkCycleScale`) | real remote is `Clicked` (§3), not `Click` |
| Input/animation/UI strings (7) | `KeyPress`, `MouseClick`, `MouseMove` (BikeScript `OnInput(type,…)` tags, `:440–595`), `Morph` (GUI `WaitForChild`, `…Gui.Morph.Morph:20`), `Strike` (`GravewoodClockBats.strike(…)`, `:19`), `DropFromSky`, `OpenPresent` (animation-name comparisons `name == "…"`, `[nil].Animate:118,176`) | no remote method |
| ReplicaController internals (3) | `ReplicaRemoteEvents`, `replicaRemoteEvents`, `SetupRemoteEvent` | local var `:42`; local function `SetupRemoteEvent = function(name)` `:62`, `…RS.ReplicaController` |

## 3. Direct-instance catalogue (graph/corpus-visible; mostly not in the profile list)

Graph counts are for the 500-script graph cap and are duplicate-inflated by
`[nil-parented]` copies; “distinct” notes give the deduplicated reading.
Direction: out = client Fire/InvokeServer; in = `OnClientEvent` handler;
bidir = both seen.

| Remote (instance path) | Dir / method | Graph calls | Static schema | Evidence |
| --- | --- | --- | --- | --- |
| `workspace.Main.ChangeFace` | out Fire | 50 (1 distinct script, ~21 player copies) | `(faceInstance, textureString)` | `[nil].Animate:270,334` |
| `script.Parent.Clicked` (per-tool) | out Fire | 48 | `(Vector3)` / `(v)` | `[nil].Backpack.Snowball.SnowballLocal:33,48`; also `…Gear.Penguin Power Pet.LocalScript` dispatcher `Click` |
| `workspace.Animation.AnimationStopped` | out Fire | 42 (1 distinct) | `(string name)` | `[nil].Animate:310,369` |
| `workspace.Animation.AnimationStarted` | out Fire | 21 (1 distinct) | `(string name)` | `[nil].Animate:314` |
| `workspace.TutorialService.PlayerAction` | out Fire | 22 | `(string subAction, boolean\|expr)` | `[nil].B5.PizzaToolLocal:18`; `WorkTool:378–463` |
| `workspace.Dialog` | bidir Fire | 6 out | `(string subAction, expr)`; inbound also shadow-seen (§4) | `…NPCDialog:56,71` |
| `workspace.PetService.Petting` | out Fire | 8 | see §2.2 | `…PetPanel:605` |
| `workspace.Main.GivePaycheck` | **bidir** Fire + `OnClientEvent` | 1 out | out `(p2, p3)` expr,expr; in handler `ShowCheck(p,p2,p3)`, `p2 ∈ {"Daily Check","Paycheck","Uncashed Paycheck"}` | `…GuiTop.Paycheck.Paycheck:256,278,:163–177`; plus `.GivePaycheck.Event` Bindable `:279` |
| `workspace.Main.CheckForUncashedChecks` | out Invoke | 1 | `()` → `v6` (count/flag used at `Catalog:157`) | `…GuiTop.Catalog.Catalog:157` |
| `workspace.Main.BuyPresentCoins` | out Invoke | 2 | **inconsistent**: `(nil, v)` at `BuyPresent:33` vs `(parent2)` at `PresentMenu:127` — arg-shape ambiguity, §7 | `…Gui.BuyPresent.BuyPresent:33` |
| `workspace.Main.PlacePizzaSlices` | out Fire | 3 (1 distinct) | `(parent, frame.CFrame)` | `[nil].B5.PizzaToolLocal:67` |
| `workspace.Main.RefreshJobsCompleted` | out Fire | 3 (1 distinct) | `()` | `[nil].B5.PizzaToolLocal:73` |
| `workspace.Main.UpgradeSequenceComplete` | out Fire | 1 | `()` | `…Gui.Upgrade.Upgrade:801` |
| `workspace.Main.FreeProducts` | out Fire | 2 (StarterGui dup) | `(data.ProductId)` | `…GuiTop.Catalog.Catalog:160` |
| `workspace.Main.GetPlayerInfo` | out Invoke | 1 | `()` → `isNewPlayer` | `…ChooseJob:169` |
| `workspace.Main.FilterString` | out Invoke | 3 | `(nil, text, "NonChat")` | `…GuiManager.TextInput:43` |
| `workspace.Main.GetTop100` / `GetTop50` | out Invoke | 1 / 1 | `(v4 or v6)` / `()` | `…AssetPicker:196`; `…Prompts.GetId.GetId:111` |
| `workspace.Main.RequestBulkDecalSwap` | out Invoke | 1 | `(p, p2)` pass-through wrapper | `…SwapPosterDecalClient:11` |
| `workspace.Main.AssetIdChanged` / `AssetUsed` | out Fire | 1 / 1 | `(v5, list2[1], list2[2])` / `(v4 or v6, …)` | `…AssetPicker:169,170` |
| `workspace.Main.SetDevTouchMovementMode` / `SetDevComputerCameraMode` | out Fire | 2 / 2 | `(enumString)` — dev-camera leftovers in BikeScript | `[nil].B1.BikeScript:578–688` |
| `workspace.GameService.OrderChosen` | out Fire | 1 | `(p.Name)` string | `…FoodMenu.Hint.FoodMenu:24` |
| `workspace.GameService.RegisterButtonPressedNoCustomer` | out Fire | 1 | `(v13, part)` | `…WorkTool:618` |
| `workspace.GameService.DraggingStarted` | out Fire | 1 | `(v)` | `…WorkTool:814` |
| `workspace.GameService.GlobalConnector` | out Fire | 1 | `(p, p2, …)` — variadic forwarder (GuiManager) | `…GuiManager:52` |
| `workspace.GameService.NofityFoodOrderComplete` (sic) | in OnClientEvent | 0 out (graph remote query: 0) | handler `(p, p2, p3)` / `(p, p2)` at two sites | `…FoodMenu:57`; `…WorkTool:73` |
| `workspace.GameService.OvenPizzaReadyAnimation` | in (shadow only) | 0 corpus hits for the name | §4: `(ImageLabel Bar)` | shadow seq 1–73 (§4) |
| `workspace.GameService.RefreshOrderBoard` | in (shadow only) | 0 corpus hits (`OrderBoard` only in `…RS.Enums:1596` images table) | §4: `(array of ≤4 tables)` | shadow (§4) |
| `workspace.TutorialService.NewDough` / `NewPizza` | out Fire | 1 / 1 | `(part)` | `…WorkTool:843,907` |
| `workspace.TutorialService.RemoveArrows` | FireClient (server-side code in RS module) | 1 | `(self.LastOccupant)` | `…RS.Kit2010:743` |
| `workspace.PetService.FeedPet` | out Fire | 4 | `(foodString)` | `…PetPanel:1058` |
| `workspace.PetService.Command` | out Invoke | 1 | `(p)` → bool branch | `…PetPanel:933` |
| `workspace.PetService.RefreshPanel` / `SetName` / `ThrowPet` / `PlayBall` / `SetCustomHat` | out Fire | 6/2/2/2/4 | `()` / `(v14)` / `()` / `()` / `(hatName, assetId, false)` | `…PetPanel:593,1021,1044,1072,946` |
| `script.Parent.CreateBike` / `CleanupBike` | out Invoke | 2 / 2 | `(Tool, Torso)` | `[nil].BikeScript:360,409` |
| `workspace.Main.ShowSellButton` | Bindable `Fire()` (local) | — | `()` — client-local bindable fired from Animate, **not** a RemoteEvent call | `[nil].Animate:235` |
| `workspace.Animation.PlayAnimation` / `StopAnimation` / `RegisterAnimations` / `PreloadAnimations` / `OverrideCoreAnimation` / `ResetCoreAnimations` | in OnClientEvent | inbound handlers sampled | `(p,p2[,p3])`, `(...)` | `[nil].Animate:391–539` |
| `game.ReplicatedStorage.RagdollEnabled` | in OnClientEvent | — | handler `Ragdoll` | `[nil].RagdollLocal:22` |

Not exhaustive: the graph reports **87** distinct remote names in its
500-script cap and 433 calls; the summary action only ever returns the top 10
(`src/tools.ts:5942 topRemotes(10)`), and a bare `FireServer` corpus search
truncates at 200 of 494 hits, front-loaded with `[nil-parented]` duplicates.
Names beyond the table above exist (e.g. more `script.Parent.*` tool remotes)
and are neither confirmed nor denied here.

## 4. Shadow traffic, learned schemas, templates (stored, other sessions)

`remote_shadow_query{limit:5}` → store stats: **total 73, dropped 0,
truncated 0; byRemote `OvenPizzaReadyAnimation` 67, `RefreshOrderBoard` 3,
`Dialog` 3; all RemoteEvent, all direction `in`**; clients `Solara#5565`
(seq 1–~65) and `Frost#5828` (seq 66–73).

`remote_schema{}` (no args) returns exactly those 3:

| RemotePath | Dir | Samples / conf. | Learned args |
| --- | --- | --- | --- |
| `game.Workspace.GameService.OvenPizzaReadyAnimation` | in | 67 / high | arg0: `table` ×67, sample = `ImageLabel "Bar"` instances under `game.Workspace.Ovens.Oven[n].Door.Meter.SurfaceGui.ProgressBar.Bar` |
| `game.Workspace.GameService.RefreshOrderBoard` | in | 3 / medium | arg0: `array` ×3, sample = array of 4 tables (depth-truncated at storage, `max depth 4`) |
| `game.Workspace.Dialog` | in | 3 / medium | arg0: `string` `"BubbleClicked"` ×3; arg1: `table` ×3, sample = `Part "Head"` of `game.Workspace.Customers.CustomerTemplate[1].Head` |

Impact on schema confidence, stated plainly:

- **Outbound schemas (§2–§3) rest entirely on static call-site text.** The one
  inbound sub-action corpus shows for `Dialog` is `ClickedBubble` with an
  Instance arg (`NPCDialog:56`: `workspace.Dialog:FireServer("ClickedBubble", instance)`);
  shadow shows the *reverse* direction with value `"BubbleClicked"` (different
  string!) and a Head part. Static and shadow agree that arg0 is a string and
  arg1 is an Instance-shaped value, but the exact sub-action vocabulary and
  direction per sub-action cannot be pinned from either source alone.
- **All 62 CONFIRMED profile names have zero traffic evidence** — the shadow
  store's only 3 remotes (`OvenPizzaReadyAnimation`, `RefreshOrderBoard`,
  `Dialog`) are none of the 62 (`Dialog` ≠ `DialogueRemote`), and no shadow
  events exist for any dispatcher or direct outbound remote in this store.
  `remote_schema{remotePath:…}` for them would return typed
  `remote_path_not_found` (MB-19 behaviour) — untested here, not needed.
- **Template quality from traffic is misleading for firing:** `remote_template{}`
  renders all 3 inbound events as `FireServer` calls (method is derived from
  class only — `RemoteEvent → FireServer` — ignoring recorded direction `in`),
  e.g. `RefreshOrderBoard:FireServer({ nil, nil, nil, nil })` (depth-defaulted
  collapse) and `OvenPizzaReadyAnimation:FireServer(__INSTANCE("ImageLabel",…))`.
  Replaying these client→server would fire the wrong direction with a
  server-internal Instance argument. A static-call-site template would be
  correct for outbound remotes, but **no such tool exists** on the 140 surface:
  `reference_graph` gives only `argTypes` (`expr` for most non-literal args,
  e.g. `GivePaycheck ["expr","expr"]`), and corpus snippets are the de facto
  template source. See MCP Interview.

## 5. Economy flows, end to end (traced through remotes + scripts)

Currency anchor: `LocalPlayer.Moneyz.Value` is the client-visible balance
(`…Gui.Upgrade.Upgrade:868` watches `Moneyz` changes and gates a `"Shack"`
upgrade on `Moneyz.Value >= 100`; `…GuiManager:138` maps `Moneyz` UI to
“Buy Coins”). All spending below is server-debited (client only sends intent);
no client-side balance write was found. Server code is unseen (§1), so
“server validates X” is inference from InvokeServer bool-branching, marked †.

1. **Work loop (pizza → order → pay accrual).**
   `OrderChosen(p.Name)` (`FoodMenu:24`, out) → make the pizza:
   `NewDough(part)` / `NewPizza(part)` (`WorkTool:843/907`, TutorialService),
   dispatcher `AddIngredientToPizza(target,name)` (`WorkTool:338`),
   `UpdateProperty(obj,"CFrame",cframe)` (`:370`), `SlicePizza(part,waitForServerCopy)`
   (`:720`) or `SliceObject(part)` (`:795`), `PlacePizzaSlices(parent,CFrame)`
   (`PizzaToolLocal:67`), `AssignPizzaToBox(pizza,box?)` (`WorkTool:1114–1138`),
   `AddPizzaToBackpack(part.Parent)` (`:785`), `CloseBox/OpenDrawer` (`:772/:749`),
   dragging/object verbs `DraggedTo*` sub-actions on `PlayerAction` (§2.4),
   `DraggingStarted(v)` (`WorkTool:814`) → completion:
   dispatcher `OrderComplete(v4, v13, part.Parent)` (`WorkTool:626`) →
   server responds on `NofityFoodOrderComplete.OnClientEvent(p,p2[,p3])`
   (`FoodMenu:57`, `WorkTool:73`) → order board refresh arrives inbound
   (§4 `RefreshOrderBoard`). Cash-register no-customer path:
   `RegisterButtonPressedNoCustomer(v13,part)` (`WorkTool:618`).
   Wage accrual itself is server-side and unobserved; the client-visible
   terminus is the paycheck (§5.2). `ShowSellButton:Fire()` (`[nil].Animate:235`)
   is a local Bindable, not a sell remote.
2. **Paycheck / cash-out.**
   Inbound `workspace.Main.GivePaycheck.OnClientEvent:connect(ShowCheck)`
   (`Paycheck:278`) with handler `ShowCheck(p,p2,p3)` (`:163`): VIP branch when
   `p2 == "Daily Check" or p2 == "Paycheck"` (`:168`), distinct handling for
   `"Daily Check"` (`:175`), `"Uncashed Paycheck"` UI state (`:45,177`).
   Outbound echo `GivePaycheck:FireServer(p2,p3)` (`:256`, graph argTypes
   expr,expr) — i.e. the client fires the check-type + a second expr (likely
   the check/instance or amount captured from the inbound event) back; the
   `CashOut` GUI button (`WaitForChild("CashOut")` `:26`, click-wait `:216`)
   is the UI trigger surface, **not itself a remote**. Pre-check:
   `CheckForUncashedChecks:InvokeServer()` → `v6` (`Catalog:157`)† (existence/
   count gate before offers). A second inbound path binds
   `GivePaycheck.GivePaycheck.Event:connect(ShowCheck)` (`:279`, BindableEvent
   child) — two delivery channels for the same handler, unexplained statically.
3. **Purchases (coins-out).**
   `BuyCatalogItem(assetId, qty)` InvokeServer with bool branch† — 8 corpus
   sites (`Mailboxes:72` qty `1`, `Catalog:529` `value or 1`, `BulkPurchaseClient:202`,
   `ItemAdvertisement:68 tonumber(data.AssetId)`); mailbox equip is a separate
   Fire `EquipMailbox(assetId)` (`Mailboxes:78`). `FreeProducts(data.ProductId)`
   Fire (`Catalog:160`) for free/product-id offers. Furniture: `GetFurnitureMemory()`
   → `(v2,v3,v4)` (`EditBar:250`), placement via `UpdateProperty`/`AdjustFurnitureRotation`
   dispatcher fires (§2.1).
4. **Housing upgrades.**
   `BuyHouseUpgradeWithCoins(upgradeId, v4)` InvokeServer, `if/elseif … then`†
   (`Upgrade:173`), affordability read from `Moneyz.Value` client-side (`:868–869`),
   completion signalled `workspace.Main.UpgradeSequenceComplete:FireServer()`
   (`Upgrade:801`) after the upgrade *sequence* (animation) — purchase and
   sequence-complete are separate remotes; only the first moves money.
5. **Coin bundles / presents / codes / streak (real-money-adjacent).**
   `BuyCoinBundle(name)` InvokeServer (`BundlePurchasePrompt:143`) — bundle-name
   string, server resolves price (Robux/marketplace path unseen; `MarketplaceService`
   is in the profile module list). `BuyPresentCoins` InvokeServer with the
   1-arg vs 2-arg inconsistency (§3) (`BuyPresent:33` `(nil,v)` takes the bool
   branch `if not …InvokeServer(parent2)` at `PresentMenu:127` with one arg).
   `RedeemCode(code.Text)` Fire (`PlushiePromo:35`) — free-text code, no format
   validation visible client-side. `LoginStreakClaimed` Fire (`LoginStreak:75`)
   — stipend claim; reward amount server-side.
6. **Jobs & manager powers.**
   Job change: `SendData("ChangeJob","PlayerChannel",nil,"Delivery")`
   (`PizzaToolLocal:24`, and the `ChooseJob` GUI's `Cashier`/`Delivery` table,
   `ChooseJob:177–299`). Manager: `FirePlayer(playerInstance)` Fire
   (`LocalManagerPowers:74`, CONFIRMED §2.1); house bans via
   `SendData("BanPlayerFromHouse"/"UnbanPlayerFromHouse","HouseChannel",nil,p3)`
   (`BanList:68–72`); `GetExploiterList()` Invoke (`ExploiterList:30`) feeds the
   exploit-list UI (whose `:41` `"BanPlayer"` table entry is the INFERRED §2.3).
7. **Pets (non-currency economy).**
   `FeedPet("Cheese"|"Pepperoni"|"Sausage"|"Medicine")`, `Command(p)` Invoke bool†,
   `Petting` sub-actions, `GetPetInfo/GetAllPetsInfo` Invoke, `ShowHidePet`,
   `RevealPetTrait`, `UpdatePetDaycareStates`, `SetCustomHat(name,assetId,false)` —
   all CONFIRMED sites in §2/§3; no coin args visible at any of these sites.
8. **Trading / wages / tips — absent from corpus.**
   Substring searches (4,694,347 bytes scanned each): `Trade` **0 hits**,
   `Wage` **0**, `Salary` **0**, `SellPizza` **0**; `Tip` 35 hits are all
   `Multiplier` substrings; `Shop` hits are GUI labels (`Catalog = "Shop"`).
   There is **no peer-to-peer trading remote, wage-type remote, or tip remote
   in client/ReplicatedStorage code**. Absence is corpus-bounded: server-only
   remotes with no client call site (like the two shadow-only inbound remotes)
   would be invisible here, so this is “no evidence of trading”, not proof of
   nonexistence.

## 6. Hypotheses for the later active-probe slice (DO NOT test here)

Each: exact remote + args + expected observable effect. “Replay” = capture the
legit client call via shadow first, then re-fire with one field mutated.
Instance-typed args name the observed instance class/path where corpus/shadow
pins it; otherwise the live slice must resolve the instance first.

- **H1 — Paycheck cash-out echo.** `workspace.Main.GivePaycheck:FireServer(<p2>, <p3>)`
  replayed verbatim from a legit inbound `ShowCheck(p,p2,p3)` capture
  (`p2 ∈ {"Paycheck","Daily Check"}`). Expected: `Moneyz.Value` increases by the
  check amount exactly once; second identical fire is a no-op or error (server
  dedupes by check identity in `p3`). Falsifier: balance unchanged → `p3` is not
  a check token / cash-out goes through `CheckForUncashedChecks` instead.
- **H2 — Uncashed-check gate.** `workspace.Main.CheckForUncashedChecks:InvokeServer()`
  with no args. Expected: returns truthy/count when an uncashed paycheck exists,
  falsy/0 otherwise; correlates 1:1 with H1 success. (Static: `Catalog:157`.)
- **H3 — BuyCatalogItem qty semantics.** Network InvokeServer
  `("BuyCatalogItem", <assetId>, 1)` vs `…, 2`. Expected: `Moneyz` debited
  1× vs 2× unit price, inventory quantity +1/+2, bool return true†; qty `0`
  or negative → false/no debit (server clamp). Falsifier: qty ignored (always 1).
- **H4 — BuyHouseUpgradeWithCoins insufficient funds.** `("BuyHouseUpgradeWithCoins", <"Shack" id>, <material>)`
  with `Moneyz.Value < 100`. Expected: false return, no debit, no
  `UpgradeSequenceComplete` needed (`Upgrade:173,868–869`). Then with funds:
  debit + `UpgradeSequenceComplete:FireServer()` completes the sequence.
- **H5 — BuyPresentCoins arg shape.** Direct `workspace.Main.BuyPresentCoins:InvokeServer(<present>, <v>)`
  (2-arg form, `BuyPresent:33`) vs 1-arg form (`PresentMenu:127`). Expected:
  exactly one shape succeeds (present granted + coins debited†); the other
  returns nil/false. Resolves the corpus inconsistency either way.
- **H6 — BuyCoinBundle is name-keyed, not price-keyed.** `("BuyCoinBundle", <bundleName>)`
  InvokeServer. Expected: server resolves the bundle by name (Robux prompt or
  error toast); an unknown name returns false/error with no charge. Falsifier:
  a forged price-like second arg changes anything (there is no second arg).
- **H7 — RedeemCode free-text.** `("RedeemCode", "AAAA0000")` FireServer.
  Expected: silent no-op for invalid codes (no error surfaced client-side);
  a valid-format code from game documentation grants the promo item†.
  No format validation exists client-side (`PlushiePromo:35` sends `code.Text` raw).
- **H8 — LoginStreakClaimed idempotence.** `("LoginStreakClaimed")` FireServer
  twice in one session. Expected: stipend granted once; second fire no-op†
  (server tracks streak day). Falsifier: double grant → farming vector, report.
- **H9 — OrderComplete spoof.** `("OrderComplete", <pizzaInstance>, <orderRef>, <boxParent>)`
  FireServer (shape from `WorkTool:626`) without the preceding
  make-pizza chain. Expected: rejected/no credit (server cross-checks pizza
  state) — or, if accepted, `NofityFoodOrderComplete` inbound + paycheck
  accrual without work (critical finding). Test on expendable account only.
- **H10 — SlicePizza server-copy flag.** `("SlicePizza", <pizzaPart>, true)` vs
  `false` (`WorkTool:720`). Expected: `true` makes the server copy authoritative
  (other players see slices); `false` is local-only. Observable via a second client.
- **H11 — PlayerAction tutorial spoof boundary.** `workspace.TutorialService.PlayerAction:FireServer("GrabbedPizza", true)`
  (verbatim `PizzaToolLocal:18`). Expected: tutorial-progress flag advances†
  but no `Moneyz` change (tutorial telemetry, not economy). Falsifier: any
  balance/credit change → sub-action bus is economy-relevant.
- **H12 — FirePlayer authority.** `("FirePlayer", <otherPlayer>)` FireServer
  (`LocalManagerPowers:74`) as a non-manager. Expected: silently ignored
  server-side (role check). Falsifier: target's job cleared → privilege bug.
- **H13 — FeedPet food-string enum.** `workspace.PetService.FeedPet:FireServer("Cheese")`
  (verbatim `PetPanel:1058`). Expected: pet fed, one `Cheese` consumed from
  inventory†; an out-of-enum string (`"Pizza"`) is rejected/no-op.
- **H14 — Dispatcher registry completeness (negative control).**
  `loaded:InvokeServer("BuyCatalogItemTypo", 1, 1)` via the Network module.
  Expected: client-side error `"'BuyCatalogItemTypo' is not a valid RemoteFunction"`
  (`Network:701 format(p)`) **before any wire traffic** — confirms registry
  lookup is client-local and the 57 §2.1 names are the exact valid vocabulary.
  Falsifier: wire traffic observed → registry is server-validated instead.

## 7. Confidence limits

- **Graph cap:** `reference_graph` builds over 500 of 981 corpus scripts
  (bootstrap §8); the 87-name distinct set and all counts are cap-relative.
  `dead_remotes` inherits the cap, and its `referenced` join (profile strings
  vs graph callee-segment names) almost never intersects for dispatcher games
  — hence `referenced: 4` against 433 graph calls (§2.1). **Do not use the
  `dead_remotes` dead list / referenced count for this place.** The shadow side
  is *not* part of that defect: `dead_remotes` is profile-driven by contract,
  `src/tools.ts:6040-6043` already normalizes shadow paths to their last
  segment, and none of the 3 shadow remotes' last segments
  (`OvenPizzaReadyAnimation`, `RefreshOrderBoard`, `Dialog`) exists in the
  116-name profile inventory — so `seenInTraffic: 0` is the **correct** result,
  an informational limit of a profile-driven check, not a matching bug. (No
  residual matching bug is claimed: no profile name present in shadow traffic
  exists to demonstrate one.)
- **Duplicate inflation:** `[nil-parented]` copies repeat Animate/Backpack
  scripts per player (`ChangeFace` graph 50 = ~1 distinct script). Call counts
  in §3 say so explicitly; snippet arg shapes are unaffected.
- **Search truncation:** `FireServer` substring = 494 hits, cap 200, ordered
  with duplicate paths first — §3's direct catalogue is a *sample*, not a
  census. Per-name searches (limit 8) can miss a second call shape for the
  same name (only `BuyPresentCoins`'s inconsistency surfaced because two
  scripts differ).
- **`expr` argTypes:** graph static types rarely resolve literals
  (`GivePaycheck`, `PlacePizzaSlices` args are `expr`); §2–§3 schemas quote
  the snippet text instead and mark unknowns as expr/unknown explicitly.
- **Server unseen:** no ServerScriptService/ServerStorage scripts in corpus.
  Prices, validation, debiting and payout amounts are all server-side;
  every † in §5–§6 is inference from bool-branching and client balance reads.
- **Shadow vintage:** 73 events, 3 remotes, 2 foreign clients, no timestamps,
  all inbound. They corroborate 3 inbound schemas (§4) and nothing outbound.
- **Profile provenance:** the 116-string inventory's harvest heuristic is not
  documented in stored data (bare strings; §2.5 shows error strings and UI
  words inside it). The §6 report's class split (RemoteEvent 7 /
  RemoteFunction 4 / BindableEvent 3 / unknown 102) comes from a different
  discovery inventory and does not map 1:1 onto these strings.

## MCP Interview

Focus: schema inference gaps, dead-remote accuracy, template quality from
static call sites. All repros are against the stale 140-surface harness
server-side tools; no live client was involved.

### Bugs

- **Dead-remote finder is inverted for dispatcher-style games.** Repro:
  `dead_remotes{placeId:192800}` → 112/116 dead, `referenced: 4`,
  while `reference_graph{action:"remote",name:"BuyCatalogItem"}`
  → 0 calls but `scripts_search_corpus{query:"BuyCatalogItem"}` → 8 hits incl.
  `loaded3:InvokeServer("BuyCatalogItem", p.AssetId, value or 1)`
  (`…GuiTop.Catalog.Catalog:529`). Expected: “referenced” counts corpus string
  references (dispatcher arg-0 strings, `WaitForChild` names, sub-action
  strings) or at minimum the graph's own excluded-local-callee list (98 sites,
  names printed in every graph caveat) is folded in. Actual: only callee-segment
  names count, so the entire Network-dispatcher economy (57 names, §2.1) reads
  dead. Owning code: `dead_remotes` handler (`src/tools.ts:5992ff`, findDeadRemotes
  over reference-graph names).
- **`remote_template` fires inbound events backwards.** Repro:
  `remote_template{limit:5}` → `RefreshOrderBoard:FireServer({ nil, nil, nil, nil })`
  and `OvenPizzaReadyAnimation:FireServer(__INSTANCE("ImageLabel",…))` for
  events whose recorded direction is `in`. Expected: render `OnClientEvent`
  listener snippets (or refuse with direction) for inbound groups. Actual:
  method derived from class only (documented in the tool description, but the
  `fireCode` field invites replay). Owning code: `buildRemoteTemplates`
  (shadow template builder).
- **Profile “remotes” inventory ingests non-remotes.** Repro:
  `game_profile{action:"get"}` → `inventories.remotes` contains
  `"'%s' is not a valid RemoteEvent"` and `Tried to bind callback to
  non-existing RemoteEvent %q` (error-format constants from `Network:524/272`)
  plus UI words (`Cheese`, `Start`, `Cancel`). Expected: inventory entries
  carry at least the discovery class/path the report uses (7 RemoteEvent /
  4 RemoteFunction / 3 BindableEvent / 102 unknown). Actual: bare strings,
  lost provenance — every consumer downstream (`dead_remotes`, briefs)
  inherits the noise. Owning surface: harvest profile ingestion (`src/multi/`
  profile store) / loader discovery classification.
- **Graph summary cannot enumerate its own 87 remotes.** Repro:
  `reference_graph{action:"summary"}` → `distinctRemotes: 87` but top-10 only
  (`src/tools.ts:5942` `topRemotes(10)`); no action lists all names.
  Workaround cost here: 116 per-name `action:"remote"` calls + 24 direct-name
  calls + aggregated corpus searches to reconstruct a catalogue the server
  already computed. Owning code: `reference_graph` handler.

### Inconsistencies

- Three “remote” vocabularies for one place: profile 116 strings (incl. junk),
  graph 87 callee names, shadow 3 remotes — pairwise overlaps are tiny
  (profile∩graph ≈ `Petting/Remote/ResponseRemote`), yet all three surfaces
  present their number as “remotes” without cross-walks.
- `game_brief` headline says “116 remotes” and its `startHere` advises
  “Shadow-capture ChangeFace” — good advice for a graph-visible remote, but
  the brief never mentions the 57-name dispatcher economy that the graph
  excludes; a reader following `startHere` alone would miss every purchase.
- `remote_schema{}` returns `confirmationTier: "mutating"` warning while being
  a pure read over stored events; the warning text (“changes game/client/host
  state”) is wrong for the no-arg stored-store path.
- `BuyPresentCoins` has two client call shapes (1-arg and 2-arg, §3) — a game
  inconsistency the tools surface nowhere; only side-by-side corpus reading
  reveals it. Static schema learners should flag multi-shape callees.

### Missing

- **No static call-site template tool.** `reference_graph` knows
  method/callee/argCount/argTypes per site but exposes no “render the typical
  call” view; `remote_template` only renders shadow traffic (absent for
  outbound remotes in most sessions). Gap cost here: hand-harvesting snippets
  via `scripts_search_corpus` per name (140 queries). A
  `remote_template{source:"corpus", remote}` mode over graph sites would
  close it.
- **No dispatcher-string indexing.** The graph explicitly excludes
  `loadedN:InvokeServer("Name",…)` sites; a `dispatch` view (name → sites)
  is a one-regex addition over the same parse and would have made §2.1 a
  single call. `SendData("Name","Channel",…)` (222 hits) is similarly invisible.
- **No direction on profile/graph remote records.** Inbound-only remotes
  (`RefreshOrderBoard`, `OvenPizzaReadyAnimation`) return graph count 0 with
  the same caveat text as truly-absent names; consumers cannot distinguish
  “server→client only” from “not used” without shadow data.
- **No corpus read-by-path.** Getting Paycheck context (`ShowCheck` body,
  `CashOut` click handler) required substring probes per line-fragment
  (`ShowCheck`, `Daily Check`, `CashOut.MouseButton1Click`); a
  `scripts_get{path, offset}` server-side read would replace ~6 probes each.

### Proposed tools

- `remote_catalog{placeId}` — args: `placeId`. Gate: server-side. Behaviour:
  merge profile inventory + graph byRemote + shadow byRemote into one list
  with per-entry `class/path/direction/sources[]` (profile|graph|shadow|
  dispatcher), so “116 vs 87 vs 3” becomes one table with provenance.
  Owning file: `src/tools.ts` over `src/multi/` profile + graph + shadow stores.
- `reference_graph{action:"dispatch"}` — args: `name?` (absent = all
  dispatcher names with counts). Behaviour: parse `loadedN:Fire/InvokeServer("Name",…)`
  and `:SendData("Name","Channel",…)` sites the graph now excludes; return
  name → `[{script,line,method,argTypes}]`. Owning file: `src/analyze/referenceGraph.ts`.
- `remote_template{remote, source:"corpus"|"shadow"}` — extend existing tool:
  corpus mode renders the most common static call shape per remote
  (literal args verbatim, `expr` args as named placeholders from snippet
  variables); shadow mode must render inbound groups as `OnClientEvent`
  handlers, never `FireServer`. Owning file: shadow template builder +
  `src/analyze/referenceGraph.ts`.
- `dead_remotes` fix (behaviour change, no new tool): count a profile name as
  referenced if it appears as dispatcher arg-0, SendData name, `WaitForChild`
  arg, or graph callee in corpus; emit
  `falsePositiveRisks:["dispatcher","subaction"]` caveats when those joins are
  empty. (Shadow path matching needs **no** fix — `src/tools.ts:6040-6043`
  already normalizes paths to the last segment, and `seenInTraffic: 0` for
  place 192800 is correct because none of the 3 shadow remotes is in the
  profile inventory; a path-aware change there would be a no-op.)
  Owning file: `src/tools.ts:5992ff`.

### Context economy

- `game_profile{action:"get"}` returns a ~6.4 MB payload to read a 116-string
  list; `shape:"compact"` instead returns only counts + a 10-name `topRemotes`
  sampling error-strings (`"'%s' is not a valid RemoteEvent"` shown as a
  hybrid “top remote”). A `fields:["inventories.remotes"]` projection would
  cut this by orders of magnitude.
- Every `reference_graph` response repeats the same two caveat strings
  (~250 chars × 140 calls here ≈ 35 KB of boilerplate). A `caveats:false`
  option or caveat-ids would help batch consumers.
- `remote_schema{}` included full `recentCalls` (20 entries × argTypes) per
  remote for a 3-remote store; a summary shape (samples/confidence only)
  suffices for catalogue work.
- What worked: `scripts_search_corpus` per-name (limit 8) — `totalHits` +
  first remote-context snippet was exactly the evidence unit needed, and
  truncation is always declared.

### Worked well

- Server-side-only paths behaved as documented: every tool used here ran
  with no client attached and degraded only where honestly absent
  (graph 0-call caveat names the 500-script corpus explicitly).
- `reference_graph{action:"script"}` was the fastest context primitive:
  one call per script returned method/callee/argTypes for all sites,
  including the excluded local callees *flagged* `localCallee:true,
  confidence:"low"` with their literal first-arg types — the flag that made
  §2.1's dispatcher pattern provable without reading raw source.
- Shadow store honesty: `remote_schema`/`remote_shadow_query` returned the
  3-remote truth with sample values instead of fabricating schemas for the
  other 113 names; MB-19 path-normalisation is documented in-tool.
- `seenInTraffic: 0` from `dead_remotes{placeId:192800}` is **correct**
  (informational limit, not a bug): the tool is profile-driven by contract,
  `src/tools.ts:6040-6043` already normalizes shadow paths to their last
  segment, and none of `OvenPizzaReadyAnimation`/`RefreshOrderBoard`/`Dialog`
  exists in the 116-name profile inventory — for this place the shadow join
  is empty by construction, and no profile name present in shadow traffic
  exists to demonstrate a residual matching bug.
- Corpus search counters (`totalHits`, `scannedBytes: 4694347`,
  `truncated`, `effectiveLimit`) made absence claims auditable
  (`Trade`/`Wage` 0-hit results in §5.8 carry scannedBytes proof).
