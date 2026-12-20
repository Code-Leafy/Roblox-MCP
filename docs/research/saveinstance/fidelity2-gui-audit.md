# SaveInstance fidelity 2 — GUI completeness audit (live vs file)

**Scope.** Prove, per GuiObject class and per GUI subtree, whether the
saveinstance export contains every client-visible GUI of the local client.
File side is parsed from the `.rbxl` with a purpose-built read-only Node
walker; live side is read-only counts (`tools.roblox.*` via Code Mode) from
the attached client in Blade Ball. No mutations, firing, input, teleports, or
`executor_execute` were used. Only this file is written in the repo; the
walker lived in Temp scratch (`%TEMP%/opencode/gui-walk.cjs`, output
`gui-walk.json`) and is not tracked.

**Verdict in one line.** For *this* client's replicated DataModel the export
is complete within live-churn drift: every requested GUI class is present in
the file at essentially the live count, the local `PlayerGui`, `StarterGui`
and even `CoreGui` subtrees are all captured — and the one provably
uncapturable category is other players' `PlayerGui`s, which are absent from
*both* the live client view and the file (1 `PlayerGui` total among 9
players on both sides), i.e. a replication limit, not a loader omission.

---

## Method

### File side (read-only walker)

File: `si-12236693-853320.rbxl`, 59,112,285 bytes, host mtime
2026-12-20 15:33:39 (host-local clock; see §Bugs — clock zones make the
export↔audit gap unquantifiable from timestamps alone).

The walker implements the uncompressed binary format the loader writes
(`roblox/loader.lua` `saveinstance_export`: 0-length = uncompressed chunks;
`INST` = `u32 classId, str name, u8 service, u32 count, referents`, plus one
marker byte per referent for services; referents are delta-accumulated from
0, zig-zag transformed (`x≥0→2x`, `x<0→−2x−1`), 4-byte big-endian,
byte-plane interleaved; `PRNT` = `u8 version, u32 count, childRefs,
parentRefs` decoded the same way). It then:

- counts instances per class from every `INST` chunk;
- builds the parent map from `PRNT` and walks parent chains / BFS children
  to count descendants under every `PlayerGui` / `StarterGui` / `CoreGui`
  root, per-class GUI descendants of each subtree, GUI scripts
  (`LocalScript`/`ModuleScript`) under those roots, and the top-level
  service ancestor for every GUI instance;
- decodes the `Name` PROP column (type `0x01`) for `Player`/`PlayerGui`
  refs to identify whose `PlayerGui` it is.

**Walker self-validation (all reconcile):** header classCount 316 = parsed
`INST` chunks (316); header instanceCount 153,241 = Σ INST counts = distinct
referents = PRNT count; PRNT consumed exactly to its chunk end; `END` chunk
present; 3,671 `PROP` chunks. The export is structurally whole.

### Live side (read-only, attached client)

- `bridge_attach`: 1 client (Frost#4969, protocol 14, heartbeat fresh).
- `game_info`: placeId 13772394625 (Blade Ball), job
  `b73c39d0-…-cf7`, local player `dsadfgds42` (userId 12178230929),
  `playerCount` 9 at query time.
- `instance_find` per requested class, `limit:1`, capturing
  `totalMatches`/`totalSeen`/`snapshotAt`/`snapshotId` (snap-1…snap-31,
  2026-12-20T12:16:52Z–12:17:20Z), plus root-scoped finds for
  `LocalScript`/`ModuleScript` under PlayerGui/StarterGui.
- `class_histogram` whole-game and root-scoped
  (`game.Players.dsadfgds42.PlayerGui`, `game.StarterGui`, `game.CoreGui`),
  snapshots 12:17:26Z–12:17:27Z. Histogram counts are exact-ClassName;
  `instance_find` results matched histogram exact counts for every
  non-truncated class (e.g. `Frame` 9,059 vs exact 9,061 — `ScrollingFrame`
  is *not* folded into `Frame` in this loader's find, despite the tool
  description saying "IsA hierarchy"), so the two cross-validate. Where
  `instance_find` truncates (TextLabel/UIStroke, §Bugs) the histogram count
  is used as the live figure and the find result is quoted as a floor.

Live snapshots are **not atomic**: `totalSeen` swung 152,628 → 153,545 and
whole-game histogram `TextLabel` moved 11,422 → 11,451 within a minute.
Deltas of a few dozen nodes are therefore expected churn, and are labelled
"drift timing" below rather than omission.

---

## Delta table 1 — per GUI class, whole DataModel

Live = `class_histogram` 12:17:26Z (exact ClassName), corroborated by
`instance_find` totals 12:16:52Z–12:17:20Z. File = INST counts.

| Class | Live | File | Δ (live−file) | Verdict |
|---|---:|---:|---:|---|
| ScreenGui | 306 | 306 | 0 | matched |
| TextLabel | 11,451 | 11,427 | +24 | drift timing (runtime-created after export; find capped ≥10,000, hist. 11,422→11,451 in <1 min) |
| ImageLabel | 9,399 | 9,386 | +13 | drift timing (find read 9,368 ~25 s earlier) |
| Frame | 9,068 | 9,067 | +1 | matched (within churn) |
| ImageButton | 4,000 | 3,992 | +8 | drift timing |
| TextButton | 215 | 215 | 0 | matched |
| TextBox | 122 | 122 | 0 | matched |
| ScrollingFrame | 264 | 264 | 0 | matched |
| ViewportFrame | 129 | 129 | 0 | matched |
| BillboardGui | 131 | 134 | −3 | drift timing (all −3 inside CoreGui, §Table 2) |
| SurfaceGui | 54 | 54 | 0 | matched |
| CanvasGroup | 42 | 42 | 0 | matched |
| UIStroke | 11,922 | 11,898 | +24 | drift timing (mirrors TextLabel +24; find capped ≥10,000) |
| UICorner | 5,316 | 5,316 | 0 | matched |
| UIGradient | 4,242 | 4,242 | 0 | matched |
| UIAspectRatioConstraint | 2,403 | 2,403 | 0 | matched |
| UIListLayout | 1,698 | 1,698 | 0 | matched (find read 1,693 at 12:17:15Z, churn) |
| UIPadding | 1,078 | 1,078 | 0 | matched |
| UIScale | 248 | 248 | 0 | matched |
| UIGridLayout | 152 | 152 | 0 | matched |
| UITextSizeConstraint | 143 | 143 | 0 | matched |
| UISizeConstraint | 61 | 61 | 0 | matched |
| UIFlexItem | 6 | 6 | 0 | matched |
| UIShadow | 6 | 6 | 0 | matched |
| UIPageLayout | 2 | 2 | 0 | matched |
| UIDragDetector | 0 | 0 | 0 | matched — absent on both sides (no loader omission) |
| **Total instances (all classes)** | **153,354** | **153,241** | **+113** | drift timing (live totalSeen ranged 152,628–153,545 during the audit) |

Context rows (not GUI, for scale): `LocalScript` live 1,480 (find 1,481)
vs file 1,478; `Player` live 9 (find, snap-31) vs file 9 — matched.
`ModuleScript` live 44,859 vs file 44,859 — matched.

**No requested class is missing from the file, and no class shows a
deficit beyond −3.** There is no evidence of a loader omission for any GUI
class: the largest deltas are *positive* (live-only, created after export)
and come in correlated pairs (TextLabel +24 with UIStroke +24 — newly
created labels carrying strokes; ImageLabel/ImageButton small positives in
PlayerGui, Table 2).

### GUI outside the three GUI services also captured

The file is a whole-DataModel export, not a PlayerGui-only grab. File-side
top-service breakdown (parent-chain walk) shows e.g. `ScreenGui` also under
Workspace (2 — the live client's first find hits are
`game.Workspace.ZombieCrownClash.RoundKillCount`/`.voter`), ReplicatedFirst
(3), ReplicatedStorage (4), StarterPlayer (1) besides Players (261) and
CoreGui (35); `BillboardGui` 134 = Workspace 46 + ReplicatedStorage 66 +
Players 10 + CoreGui 9 + StarterPlayer 2 + StarterGui 1; `SurfaceGui` 54
mostly outside PlayerGui (only 1 in PlayerGui). Client-visible world-anchored
GUIs are in the file too.

---

## Delta table 2 — per GUI subtree

Descendant counts exclude the root itself on both sides (histogram
`rootPath` total = descendants; file counts are PRNT BFS descendants).

| Subtree | Live | File | Δ | Verdict |
|---|---:|---:|---:|---|
| Local `PlayerGui` (`game.Players.dsadfgds42.PlayerGui`) | 45,886 | 45,816 | +70 | drift timing (+0.15%; see per-class note) |
| `StarterGui` | 16 | 16 | 0 | matched |
| `CoreGui` | 3,170 | 3,173 | −3 | drift timing (BillboardGui 9→6 accounts for all of it) |
| Other players' `PlayerGui`s (8 other Players) | 0 visible | 0 | 0 | **replication limit** — absent live *and* in file; see below |
| GUI scripts: `LocalScript` under PlayerGui | 80 | 80 | 0 | matched (live find, `rootPath`, snap 12:17:27Z, totalSeen 45,886) |
| GUI scripts: `LocalScript` under StarterGui | 0 | 0 | 0 | matched (file: no LocalScript under StarterGui) |
| `ModuleScript` under PlayerGui | 7 | 7 | 0 | matched |
| `ModuleScript` under CoreGui | 2,069 | 2,069 | 0 | matched |

File-side roots found by the walk: exactly one `PlayerGui` (ref 21131,
parent `Player:dsadfgds42`), one `StarterGui` (16 descendants, 1 direct
child), one `CoreGui` (3,173 descendants, 48 direct children). Live
`instance_find PlayerGui` → `totalMatches` 1; `Player` → 9. The other eight
`Player` instances in the file (`loveyou10827`, `rorercv`, `Xslasher_GAYX`,
`ttooiier`, `CFhPgxDgpvW`, `urrrr1r`, `simple91191`, `t9ije0`) have **no**
`PlayerGui` child in the file — exactly mirroring the live client, which
also exposes only the local player's.

### PlayerGui subtree, per class (live hist. 12:17:26Z vs file)

Exact on both sides: ScreenGui 261, TextButton 112, TextBox 109,
ScrollingFrame 251, ViewportFrame 103, BillboardGui 9, SurfaceGui 1,
CanvasGroup 30, UICorner 2,902, UIGradient 2,437, UIAspectRatioConstraint
1,731, UIListLayout 1,071, UIPadding 386, UIScale 232, UIGridLayout 142,
UITextSizeConstraint 133, UISizeConstraint 48, UIFlexItem 6, UIShadow 6,
UIPageLayout 2, LocalScript 80, ModuleScript 7.
Drift-only deltas: TextLabel 9,165 vs 9,142 (+23), UIStroke 9,164 vs 9,141
(+23), ImageLabel 8,171 vs 8,156 (+15), ImageButton 3,835 vs 3,827 (+8),
Frame 5,222 vs 5,223 (−1). Sum of class deltas ≈ subtree Δ +70:
runtime-created/removed PlayerGui nodes between export and audit. No class
is wholesale missing from its subtree.

### StarterGui subtree

Identical composition on both sides (16 descendants): BillboardGui 1,
Frame 1, TextLabel 3, ImageLabel 2, ImageButton 2, UIStroke 3, UICorner 1,
UIGradient 2 (+1 non-GUI-class node on both sides). A template service —
already 1:1.

### CoreGui subtree (names/counts only, per audit rules)

Captured, contrary to a "protected ⇒ skipped" expectation: file 3,173
descendants vs live 3,170 (Δ −3, all BillboardGui 9→6). Every other audited
class matches exactly (ScreenGui 35, Frame 214, TextLabel 87, ImageLabel
64, TextButton 59, TextBox 1, ScrollingFrame 7, CanvasGroup 5, UIStroke 19,
UICorner 34, UIGradient 1, UIAspectRatioConstraint 9, UIListLayout 46,
UIPadding 34, UIScale 2, UIGridLayout 3, UITextSizeConstraint 5,
UISizeConstraint 10, ModuleScript 2,069).
Live top children by descendant count: RobloxGui 2,745, ExperienceChat 83,
TopBarApp 73, FoundationStyleSheets… 58, HeadsetDisconnectedDialog 32,
InGameFullscreenTitleBarScreen 25, DevConsoleMaster 20, PlayerList 9,
ToastNotification 9, TeleportEffectGui 8, then purchase/commerce apps ≤7.
Presence/count completeness in CoreGui is proven; per-property fidelity of
protected CoreGui internals was out of scope for this counts-only audit.

---

## Answer: are ALL client-visible GUIs in the file?

**Yes — for everything this client can see, within ±70 nodes (0.15%) of
live churn, with two provable exceptions that are limits of the client's
view itself, not of the loader:**

1. **Other players' PlayerGuis — NOT capturable from this client.**
   Proof: live `instance_find PlayerGui` totals 1 while `Player` totals 9;
   the file likewise contains exactly 1 `PlayerGui` (the local player's).
   Roblox does not replicate another client's PlayerGui to this client, so
   no client-side exporter (built-in or executor `saveinstance`) can capture
   them. Capturing them would require a server-side export or the other
   clients themselves. Cause verdict: **replication limit**.
2. **Anything created after the export instant** (and, symmetrically,
   anything destroyed before it): the +70 PlayerGui / +24 TextLabel drift
   above is exactly this. Not an omission — the file is a snapshot.
   Cause verdict: **drift timing**.
3. **Not provably capturable here:** GUIs that exist only on the server and
   never replicate to any client under audit (e.g. GUIs parented server-side
   that are never cloned to a PlayerGui), and non-DataModel overlays
   (executor Drawing/UI, native OS chrome). These leave no trace in either
   the live client enumeration or the file, so this audit can neither
   confirm nor deny them; they are outside what a client-side saveinstance
   can ever see. Cause verdict: **replication limit** (by construction).

Notably *not* in the uncapturable list, despite common assumptions:
**CoreGui is captured** (3,173 descendants, counts match live to −3), and
world-anchored GUIs (Workspace/ReplicatedStorage BillboardGuis, SurfaceGuis,
the ZombieCrownClash ScreenGuis) are captured. No GUI class required by the
audit is absent from the file, and no subtree shows a loader-omission
signature (a whole class/subtree at zero in file but non-zero live).

---

## Bugs found

- **`instance_find` match cap truncates large classes.** `TextLabel` and
  `UIStroke` returned `totalMatches: 10000, truncated: true` with
  `totalSeen` stopping at ~59–61k of ~153k nodes — the scan aborts once the
  match cap is hit, so no paged total ≥10,000 is obtainable from
  `instance_find` alone. Worked around with `class_histogram` exact counts
  (same snapshotAt), but the find tool should either raise the cap, keep
  scanning for the true total, or expose a `countOnly` mode.
- **Live counts are not atomic and swing visibly.** Within ~30 s:
  `totalSeen` 152,628→153,545; histogram `Player` read 8 in one whole-game
  snapshot vs 9 from `instance_find`/`game_info` seconds apart;
  `TextLabel` 11,422→11,451. Any future fidelity gate comparing file vs
  live must budget a churn tolerance (here ±~0.5% whole-game) or freeze the
  game state; exact-equality checks will false-fail.
- **Clock skew blocks export-age reasoning.** File mtime is host-local
  (15:33) while live `snapshotAt` values are UTC (12:17Z); without a shared
  reference the export↔audit interval can't be stated, only bounded by the
  observed churn. (The walker's `END` chunk name reads `END\0` — spec
  form, handled fine; not a loader bug.)

## Did not work well

- `instance_find`'s description promises IsA-hierarchy matching, but
  observed totals are exact-ClassName (Frame excludes ScrollingFrame).
  The mismatch between docs and behaviour cost a cross-check against
  `class_histogram` for every class; whichever is intended, description
  and behaviour should agree.
- Extracting the live per-class numbers with the 10k cap meant the primary
  evidence for the two largest GUI classes (TextLabel, UIStroke) rests on
  `class_histogram` rather than the requested `instance_find` paging;
  snapshotAt alignment (12:16:52Z hist. vs 12:17:26Z hist.) had to be
  reconciled manually.
- The file side had no checked-in parser to reuse (by design — scratch
  walker only), so ~120 lines of format code were re-derived from
  `loader.lua`'s encoder (`siEncodeReferents`/`siInterleave`) before any
  counting could start. It validated cleanly (all counts reconcile), but a
  tiny shared read-side reference would have saved the detour.

## Wishes

- An `instance_find` `countOnly`/exact-total mode (or a higher, documented
  match cap ≥ 50k) so classes like TextLabel/UIStroke can be totalled
  without falling back to the histogram.
- `class_histogram` to also return a per-subtree breakdown (PlayerGui /
  StarterGui / CoreGui GUI-class counts in one call) — this audit needed
  three extra root-scoped histograms to get Table 2.
- The export manifest/result to record, per GUI subtree, descendant counts
  at export time (and the export's UTC timestamp inside the artifact), so
  file-vs-live audits can compare against the export's own numbers instead
  of re-parsing 59 MB — and can state drift as a function of a known age.
- A way to enumerate other players' PlayerGui *presence* server-side (e.g.
  via a profile/inspect tool) to turn "replication limit" from an inference
  into a directly evidenced negative for games where other clients'
  PlayerGuis matter.
