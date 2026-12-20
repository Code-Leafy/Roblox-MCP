# Fidelity live verification — B3 (one full Blade Ball export, walker delta vs A4)

- **Cell:** `roblox-mcp-8bybl8-mxvqij569jf` (B3) · **Epic:** `roblox-mcp-8bybl8-mxvqij24r3f` · **Coordinator:** RedMountain
- **Branch:** `feat/saveinstance-serializer` (verified; working tree carries B1/B2's uncommitted
  `roblox/loader.lua` + test changes). **No tracked code edited by this cell** — docs-only output.
- **Method:** ROBLOX MCP only (`tools.roblox.*` via execute), single client, sequential. One reload, **one**
  export dispatch (never re-run), then polling, then a host-side read-only walker
  (`rbxl-walk-b3.mjs`, Temp scratch) over the artifact the export left behind.
- **⚠️ Headline outcome: the export did NOT complete.** It wrote 34,532,059 B across 235 of 312 classes,
  stalled at `instancesDone=104807/154771` with no further write after elapsed 24.4 s, the client then
  detached (~11:35Z), and the 15-minute ceiling passed with no `END`/`PRNT`. Everything below is measured
  on that **truncated-but-cleanly-framed partial file** and labelled as such: chunk-boundary walk reaches
  EOF exactly, but there is no `END` chunk, so this artifact is **not Studio-ready** and whole-place
  totals for the un-emitted classes are UNVERIFIED. The emitted portion is nevertheless decisive evidence
  for G1/G2/G3 (see verdict table).

## Sequence (verbatim evidence)

| # | Step | Result |
|---|---|---|
| 1 | `executor_status` | `Frost#8979` attached, `pendingJobs=0` (old key from prior session) |
| 2 | `executor_execute` place check on `#8979` | `PlaceId=13772394625` (Blade Ball), JobId `fda1e0e9-…-a0f9-9de1227b964d` |
| 3 | Loader reload `loadstring(game:HttpGet("http://127.0.0.1:8787/loader.lua"))()` on `#8979` | ok, source **519,366 B**, `pcall(fn)` → table, 295 ms |
| 4 | `executor_status` after reload | new key **`Frost#8561`**, scan 11:26:11Z, `saveinstance`/`writefile`/`appendfile`/`readfile`/`isfile`/`crypt.hash`/`decompile` present; `pendingJobs` settled to 0 |
| 5 | **ONE** `saveinstance_export` | `confirm:true, timeoutMs:600000, client:"Frost#8561"`, options nested (running host is the pre-PR schema `saveinstance_export({options,confirm,timeoutMs,client})`, same as prior live-verification cell): `{root:"game", format:"binary", engine:"auto", maxInstances:200000, maxBytes:268435456, timeBudgetMs:600000, scripts:{mode:"decompile-or-placeholder", saveBytecodeIfNoDecompile:false, perScriptTimeoutMs:3000}}` |
| 6 | Export call result | **Shim timeout** at ~60 s: `MCP error -32001: Request timed out` — expected shim behaviour; loader continued detached. **Not re-dispatched.** |
| 7 | Polling (status + in-client `isfile`/`#readfile` + console) | exportId **`si-10139577-449222`**; progress to `elapsedMs=24437, instancesDone=104807/154771, bytesWritten=34532059` at 11:26:48Z; then **no new progress and no file growth for ~9 min**; in-client reads confirmed `.rbxl` present at exactly 34,532,059 B, no `.partial` sibling |
| 8 | Client loss | between the 11:31Z poll (`pendingJobs=1`) and 11:35Z poll (`unknown_client` / bridge `clients:[]`, `attached:false`); host processes `RobloxPlayerBeta` + `Frost` still alive — loader heartbeat/session expired while the job was pending. Polls at 11:38Z, 11:40Z, 11:41:38Z still 0 clients |
| 9 | Ceiling | 15 min from dispatch start (≈11:26:24Z, derived from last progress `elapsedMs`) reached ≈11:41:24Z incomplete; polling stopped per brief |

## Artifact (host-side, read-only)

- **Path:** `C:\Users\Artin\AppData\Local\Frost\data\Workspace\.roblox-mcp\exports\si-10139577-449222.rbxl`
- **Size:** 34,532,059 B · **mtime:** 2026-12-20T14:56:48.296+03:30 (= 11:26:48Z, the last progress write)
- **SHA-256** (`Get-FileHash`): `7E8E3F8D57DFD56BA2062F3077AE31A97610605A8B037DC4540B65D7D813B341`
- **Header:** `<roblox!` magic ✓, version 0, reserved zero ✓, **classCount=312, instanceCount=154,771**
  (A4 baseline file: 316 classes / 157,929 instances / 32,122,527 B).
- **Walker:** 235 INST + 2,738 PROP + 1 SSTR fully framed; INST instance-sum parsed = 149,662;
  walk ends exactly at EOF **at a chunk boundary but with no `PRNT` and no `END`** → truncated artifact.
  All 235 INST chunks size-exact; all parsed `0x22` columns consume their chunk exactly
  (ObjectCount=0, ExternalCount=0 throughout).

## Per-criterion verdicts vs A4 baseline

| Criterion (A4 gap) | Verdict | Evidence (this run, emitted portion unless stated) |
|---|---|---|
| **G1 Content `0x22`** (baseline: 0 chunks; 65 pairs / 62,241 inst missing) | **PASS (emitted) / UNVERIFIED (whole place)** | **45 `0x22` PROP chunks across 20 classes** (Workspace, UserInputService, Folder, Model, Sound, ImageLabel, ImageButton, MeshPart, Shirt, Pants, Animation, SpecialMesh, Decal, SurfaceAppearance, ScrollingFrame, Texture, ParticleEmitter, CharacterMesh, Beam, Trail); **45,088 Uri values / 20,026 None / 0 Object**; samples are real URIs (`Sound.AudioContent=rbxassetid://16759110468`, …). Whole-place pair total cannot be certified — 77 classes were never emitted. |
| **G2 AttributesSerialize** (baseline: 0 chunks) | **PASS (emitted) / UNVERIFIED (whole place)** | **234 `AttributesSerialize` PROP chunks (one per emitted class)**, **18,626 non-empty blobs / 1,350,037 blob bytes** over 104,807 instances in emitted classes; first blob decodes with sorted names (`ACTIVE_Players, AFK_Players, AreInvitesEnabled, BALL_HITBOX, …`) — sorted-order contract visible live. |
| **G3 Terrain** (baseline: classic present, expanded blocked) | **PASS (classic)** | `SmoothGrid=109,846 B`, `PhysicsGrid=80,126 B` — **byte-identical lengths to A4/A3**. No `0x23` chunk in the emitted stream; Expanded/`MaterialColors` remain the proven-blocked sub-path per A3 (not exercised by this classic place). |
| **G6 ModuleScript Source** (baseline: absent 44,873/44,873) | **UNVERIFIED** | The `ModuleScript` class was **never emitted** (export stalled before its flush — see Bugs). No ModuleScript Source header sample exists in this artifact to compare Roblox-MCP vs Frost headers. LocalScript/Script (below) already carry the Roblox-MCP decompile header, which is the expected ModuleScript header shape once emitted. |
| LocalScript / Script Source (baseline: 100% non-empty) | **PASS (emitted)** | LocalScript **1,399/1,399 non-empty** (3,596,922 B), Script **51/51 non-empty** (32,854 B); header sample: `-- Decompiled by Roblox-MCP (github.com/Code-Leafy/Roblox-MCP, MIT) -- …` (Roblox-MCP, not Frost). Counts differ from baseline file (1,864/63) — live-place drift between sessions, stated not reconciled. |
| Dedup / SSTR (baseline: 1 empty entry) | **Measured; result-envelope field UNVERIFIED** | SSTR holds exactly **1 entry** (empty string, version 0, exact consumption); 6,840 SharedString (0x1c) references all index 0 — same collapse-to-empty pattern A4 flagged for mesh/CSG blobs. `dedupHits` from the result envelope: **UNVERIFIED** (shim timeout lost the envelope). |
| Tier-2 counters / scripts counts / `complete` | **UNVERIFIED** | No result envelope survived the shim timeout and the client detached before completion; no `skipped.*`, tier-2, placeholder, or `complete` values exist for this run. |
| Framing / completeness (design §1.1) | **FAIL** | No `PRNT`, no `END`; 235/312 classes written. File is a clean chunk-boundary truncation, not a corrupt stream — but it is not a valid place file. |
| Empty-name class (A4 anomaly: 1 class, 5 inst) | **Still present (emitted portion)** | 1 empty-name INST class among the 235 emitted. |

### Delta headlines vs A4 baseline

- Content: **0 → 45 chunks / 20 classes / 45,088 Uri values** (emitted portion).
- AttributesSerialize: **0 → 234 chunks / 18,626 non-empty blobs / 1.35 MB**.
- Terrain grids: **unchanged, byte-identical lengths**.
- File size: **34,532,059 B partial** vs 32,122,527 B complete baseline (+2,409,532 B despite 77
  un-emitted classes) — growth is consistent with G1+G2 payload landing.
- ModuleScript Source: **0 → still UNVERIFIED** (never emitted this run).

## Remaining honest gaps

1. **Export completion itself** — the run stalled after the 235th class flush and never reached
   `PRNT`/`END`; no completion result exists. Cause is UNVERIFIED (no error surfaced; see Bugs).
2. **ModuleScript Source fix** — cannot be confirmed from this artifact; needs a completed export.
3. **Whole-place G1/G2 totals** — 77 classes (incl. ModuleScript, Sky-face classes beyond those emitted)
   un-emitted; per-class pair completeness vs the A1 65-pair matrix is not certifiable here.
4. **Result-envelope counters** (`dedupHits`, tier-2 `content`/terrain, script placeholder counts,
   `complete`) — lost with the shim timeout; UNVERIFIED.
5. **Studio acceptance** — not claimed (brief: coordinator owns the Studio log check). Note however
   this artifact **cannot** pass a Studio open as-is (no `PRNT`/`END`); see handoff.
6. Pre-existing A4 gaps untouched by this wave and still visible where emitted: SharedString mesh/CSG
   blobs collapse to index 0 (6,840 refs → the single empty entry); empty-name class present.

## Studio-ready handoff (for coordinator)

- **Artifact:** `C:\Users\Artin\AppData\Local\Frost\data\Workspace\.roblox-mcp\exports\si-10139577-449222.rbxl`
  (34,532,059 B, SHA-256 above).
- **⚠️ Do NOT treat as the final verification file:** it is truncated (no `PRNT`/`END`, 235/312 classes).
  A Studio open attempt is expected to fail/repair on incompleteness alone and would prove nothing about
  G1/G2 Studio tolerance. The useful Studio check needs a **completed** re-export after the stall in
  Bugs #1 is fixed — that re-run is a fresh dispatch decision for the coordinator (this cell was
  one-export-only and did not re-dispatch). Once a complete file exists, the same path pattern applies:
  `…\.roblox-mcp\exports\si-<id>.rbxl`, verify `END` at EOF host-side first, then Studio log.

## Bugs found

Filed back to coordinator (RedMountain) — no tracked code edited by this cell.

1. **Export stalls mid-serialize and never completes (new, blocking).** After flushing 235 classes
   (34,532,059 B, elapsed 24.4 s), the writer made no progress and no writes for ~9 minutes until the
   loader session expired (bridge clients → 0). The next un-emitted script class is `ModuleScript`
   (LocalScript/Script columns emitted fine, Roblox-MCP headers, exact consumption), so the stall is
   consistent with the ModuleScript Source column (per-instance decompile of ~45k server scripts under
   `perScriptTimeoutMs:3000`) never returning/flushing — but the precise cause is UNVERIFIED: no error
   result, no progress, and the client detached before any diagnostic could be captured. This blocks
   B3 completion and any Studio-ready artifact at Blade Ball scale.
2. **Shim timeout loses the result envelope permanently.** The 60 s MCP shim timeout returned
   `-32001` and there is no host-side way to retrieve the detached job's eventual result
   (`dedupHits`, tier-2/script counters, `complete` all UNVERIFIED). Polling recovered the artifact
   path/progress only via `/log` + executor FS.
3. **No completion signal on the FS.** Unlike the prior cell's phantom-partial, the file here is real
   and final-named (`.rbxl`, not `.partial`) while still incomplete — a consumer correlating by
   "final name exists" would ingest a truncated place. Only the missing `END` distinguishes it.
4. **Session expiry while a job is pending is silent.** Bridge dropped to 0 clients with no
   job-level failure recorded in `recentLogs`; the last word was the 24.4 s progress snapshot.

## Did not work well

- The one-export constraint + shim timeout + client detachment meant zero diagnostic access to the
  stalled column (which class/property/instance the column pass was on). A progress heartbeat
  naming the current class during column reads would have localized Bugs #1 in-run.
- Poll cadence burned ~15 wall-clock minutes to certify a stall that was evident by minute ~5
  (byte-identical file + identical progress). The brief's ceiling was followed, but most polls after
  minute 5 carried no information.
- `executor_status.game` remained unavailable as a place proof; PlaceId required an in-client read
  (same as prior cells).

## Wishes

- Loader progress heartbeats that name the class/property currently being column-read (and a
  per-script decompile counter during script classes), so a stall localizes itself.
- A host-side way to fetch a detached export's final result after shim timeout (job-status by
  exportId), instead of envelope-or-nothing.
- A bounded live re-run once Bugs #1 is fixed, with the same walker script, to close G6
  (ModuleScript) and whole-place G1/G2 totals — the walker is parameterized by path and ready.
- FS completion marker readable host-side without the client (e.g. the `.partial`→final rename the
  design describes, or an `END`-presence check documented in the saved-path log line).
