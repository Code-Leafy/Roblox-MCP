# Work at a Pizza Place — MCP interview backlog (Epic 3 synthesis)

Cell: `roblox-mcp--5xvyr-mxxc6bwmwnt` · Epic: `roblox-mcp--5xvyr-mxxc6btdvci` ·
Worker: GreenHawk (`muse-ember-1.1-free`) · Coordinator: WiseWolf

Deduped backlog harvested from every `## MCP Interview` section in the
sibling slices (`00, 01, 02, 03, 04, 06`). No new live calls were made.
Attribution syntax: `[00:Bugs, 01:Bugs, 03:Missing]` = slice number +
interview subsection. A composite raw bullet that raised two distinct MCP
defects is cited under both backlog items (merge notes say so explicitly).

## Method, counts, and ranking rule

**Raw harvest (auditable count).** A top-level `- ` bullet under each
file's `## MCP Interview` heading (counted mechanically over the six
sibling files; headings and prose lines excluded):

| Slice | Bugs | Inconsistencies | Missing | Wishlist | Proposed tools | Context economy | Worked well | Canonical subtotal |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 00-bootstrap | 7 | 4 | 3 | 4 | 3 | 4 | 7 | **32** |
| 01-services-instance-map | 7 | 5 | 5 | 5 | 3 | 5 | 4 | **34** |
| 02-scripts-modules-ui-gui | 5 | 4 | 4 | 4 | 2 | 3 | 5 | **27** |
| 03-remotes-economy | 4 | 4 | 4 | 0 | 4 | 4 | 5 | **25** |
| 04-player-jobs-cooking-delivery-data | 5 | 4 | 5 | 5 | 4 | 4 | 5 | **32** |
| 06-frost-cross-check | 5 | 5 | 5 | 3 | 4 | 3 | 5 | **30** |
| **Canonical total** | **33** | **26** | **26** | **21** | **20** | **23** | **31** | **180** |

Slice 06 adds an eighth interview subsection, `Frost-vs-ours` (6 bullets),
harvested here as backlog items B24/B33 and guard W13 — **raw total 186**.
Two structural facts the table preserves honestly: slice **03 has no
Wishlist heading at all** (0 bullets; its wishlist content lives inside
Missing/Proposed), so the canonical grid is 41 populated cells of 42; and
06's subsections are headed `Bugs (our MCP)` etc. — counted under their
canonical names above.

**Dedupe rule.** One backlog item per distinct MCP defect/ask; every raw
bullet is cited in at least one item's attribution list, duplicates merged
with a `Merge:` note naming the merged slices. Composite bullets (one raw
bullet raising two defects, e.g. 06's graph-cap bullet also reporting
`requires` under-extraction) are cited under both items — attribution
counts therefore exceed unique bullets, by design, and each such case is
flagged in the item text.

**Ranking.** **P0** = blocks reverse engineering or produces wrong
results (silent truncation, inverted verdicts, dangerous replay). **P1** =
major friction/cost (repeat payments across slices, multi-KB noise,
missing primitives everyone worked around). **P2** = nice-to-have
polish/hygiene. Every backlog item carries a one-line rationale, owning
file(s) from the repo where-to-change table (`src/server.ts`, `src/tools.ts`,
`src/bridge.ts`, `src/probe/requirements.ts`, `src/probe/probes.ts`,
`src/capabilities.ts`/`capabilities.json`, `src/host/*`, `src/multi/*`,
`src/analyze/*`, `roblox/loader.lua`, `roblox/polyfills.lua`, `docs/*`),
and — for proposed tools — name + args sketch + gate + owner, or an
explicit `proposal-incomplete` mark. External-surface defects (harness
Code Mode shim, Frost) are mapped to `docs/*` tracking plus the repo-side
enabler, never silently attributed to a `src/` owner that cannot fix them.

**Result.** 35 ranked backlog items: **P0 = 9 (B01–B09), P1 = 15
(B10–B24), P2 = 11 (B25–B35)**, plus 13 worked-well regression guards
(W01–W13, separate section, labelled Keep/P2-no-change and excluded from
the backlog totals). Zero unattributed items, zero unranked backlog items.

## Coverage checklist (every interview subsection harvested)

✓ = bullets present and harvested · `—` = subsection absent in that slice
(verified: 03 has no Wishlist heading) · counts = raw bullets.

| Slice | Bugs | Inconsistencies | Missing | Wishlist | Proposed tools | Context economy | Worked well | Frost-vs-ours (06 only) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 00 | ✓ 7 | ✓ 4 | ✓ 3 | ✓ 4 | ✓ 3 | ✓ 4 | ✓ 7 | — |
| 01 | ✓ 7 | ✓ 5 | ✓ 5 | ✓ 5 | ✓ 3 | ✓ 5 | ✓ 4 | — |
| 02 | ✓ 5 | ✓ 4 | ✓ 4 | ✓ 4 | ✓ 2 | ✓ 3 | ✓ 5 | — |
| 03 | ✓ 4 | ✓ 4 | ✓ 4 | — 0 (no heading) | ✓ 4 | ✓ 4 | ✓ 5 | — |
| 04 | ✓ 5 | ✓ 4 | ✓ 5 | ✓ 5 | ✓ 4 | ✓ 4 | ✓ 5 | — |
| 06 | ✓ 5 | ✓ 5 | ✓ 5 | ✓ 3 | ✓ 4 | ✓ 3 | ✓ 5 | ✓ 6 |

## P0 — blocks RE or produces wrong results

Priority rationale is the sentence after the em-dash on each item's first
line. Owners use the repo where-to-change table.
### B01 — Harness serves a stale MCP; Code Mode catalog freezes; three tool-count surfaces disagree [P0]

— Blocks RE outright: Epic 1/2 tools did not exist through the harness for
the whole epic, and "not registered" is indistinguishable from "loader
stale" from inside.
Attributions: `[00:Bugs (catalog freeze; first-call session loss is B25),
00:Bugs (stale registration masquerades as loader staleness), 00:Inconsistencies
(77/140/177), 00:Wishlist (tools/list_changed), 00:Missing (no
harvest-resume guidance when catalog blocks the tool), 01:Inconsistencies
(three counts), 02:Bugs (no corpus-source outline on the stale surface —
surface cause only; the missing tool itself is B13), 06:Bugs (tool-schema
freeze), 06:Inconsistencies (three counts), 06:Wishlist (list_changed),
06:Frost-vs-ours (ours: 140-tool schema freeze)]`.
Merge: all "77 catalog / 140 server / 177 source" reports are one defect
with three symptoms; 00's catalog-blocked-harvest guidance bullet merges
here (its remedy is B18 `loader_freshness` + a documented direct-`/mcp`
route). The 00 wishlist staleness banner is tracked under B18 with
`loader_freshness`, not double-counted here.
Evidence: session started detached → catalog frozen at 77 enabled while
server enabled 140/140 and this tree registers 177; `scripts_harvest` /
`game_dump` unreachable via Code Mode (`Unknown tool…`), reached once via
direct Streamable HTTP `/mcp` with the config token; `players_snapshot`
→ `count 0` / `-32602 Tool not found` (00 §3–§4, 06 interview).
Owner: repo-side enabler `src/tools.ts` (dynamic listing /
`executor_tools_status`); harness shim + MCP config are outside this repo —
track in `docs/*` (restart-from-worktree-`dist` runbook, cf. index §7).
Fix sketch: honour `tools/list_changed` server-side emission on scan
changes (best-effort; shim fix is external), plus B18's freshness surface
so staleness is diagnosable in one call.

### B02 — `reference_graph` silently loads only 500 of ~982 corpus scripts [P0]

— Wrong results: at default every graph-derived count in the epic covers
~51% of scripts, ~73% of remote call sites, ~66% of require edges, with no
caveat naming the largest truncation.
Attributions: `[00:Bugs, 00:Inconsistencies (part), 01:Bugs, 01:Missing (no
corpus-size/graph-load disclosure), 01:Wishlist (corpusTotal/loaded/truncated),
02:Bugs, 02:Inconsistencies (caveats omit the load cap), 02:Missing (load
transparency, shared with B03), 02:Wishlist (load counts + cap caveat),
02:Proposed (reference_graph loadLimit extension), 06:Bugs (cap half;
requires half is B10 — composite bullet cited under both), 06:Inconsistencies
(per-remote caveat yes, script cap no), 06:Missing (cap caveats), 06:Wishlist
(typed cap metadata), 06:Frost-vs-ours (ours: 500-script graph cap)]`.
Merge: the single most-repeated defect in the epic (every slice paid it);
01's `dead_remotes` inheritance note merges here as a downstream victim
(the dead-remote inversion itself is B04). Mechanism verified in-tree:
`loadCorpusScripts` default cap 500 (`src/tools.ts:1874`), handler passes
`Math.max(limit,500)` (`src/tools.ts:5892`).
Owner: `src/tools.ts` (`reference_graph` handler + `loadCorpusScripts`),
`src/multi/*` graph loader.
Fix sketch (proposed extension, no new tool): args `loadLimit?` distinct
from result `limit`; summary gains `loadedScripts`, `corpusScripts`,
`truncated:true` + caveat whenever `loaded < corpus`; gate: server-side
(corpus already stored, no client); owner as above. Typed cap metadata on
every truncated result (06 wishlist) lands with this item.

### B03 — Graph `limit` does double duty; `count` means returned, not total; summary cannot enumerate its remotes [P0]

— Wrong results: counts lie by omission under any limit, and the 87-name
remote set the server already computed cannot be listed without ~140 calls.
Attributions: `[01:Inconsistencies (part — cap caveat buried; see also B31),
02:Bugs (limit double duty), 02:Wishlist (count = total-before-limit +
returnedCount), 02:Inconsistencies (search-vs-graph honesty split — search
half is guard W03), 02:Worked well (cap experiment quantified the loss in
one call; cited as B02 evidence), 03:Bugs (graph summary cannot enumerate its own 87 remotes),
03:Inconsistencies (116/87/3 vocabularies — union view is B04; enumeration
half here)]`.
Evidence: `remote{Clicked, limit:5}` → `count:5` indistinguishable from a
5-caller total (full-load truth: 50); `summary` returns `distinctRemotes:87`
with top-10 only (`src/tools.ts:5942 topRemotes(10)`); `limit` both raises
the load cap (`:5892`) and slices results (`appliedLimit`, `:5932`).
Per-remote caller cap (50, beyond `MAX_CALLS_PER_SCRIPT=500` per-script at
`src/analyze/referenceGraph.ts:153`) is labelled only as `truncatedRemotes`
(02 Inconsistencies — cited here).
Owner: `src/tools.ts` (`reference_graph` handler), `src/analyze/referenceGraph.ts`.
Fix sketch: split `loadLimit`/`limit` (with B02); every `count` becomes
total-before-slice plus `returnedCount` (the convention
`scripts_search_corpus` already models via `totalHits`); `summary` /
`remote` gains a names-only enumeration mode (`namesOnly:true` →
all distinct remote names + counts). Gate: server-side.

### B04 — `dead_remotes` inverts on dispatcher games; no merged remote catalogue [P0]

— Wrong results at scale: 112/116 economy names flagged dead while 57 are
confirmed live call sites; three remote vocabularies (116 profile / 87
graph / 3 shadow) cannot be reconciled with current tools.
Attributions: `[03:Bugs (dead-remote inversion), 03:Inconsistencies (three
vocabularies; game_brief dispatcher blindness is B20), 03:Proposed
(remote_catalog; dead_remotes fix), 06:Bugs (dead vs graph universes),
06:Inconsistencies (referenced-4 vs 87), 06:Missing (remote inventory from
profile), 06:Proposed (remote_inventory — proposed subset of remote_catalog;
own index row, see footer tally), 06:Frost-vs-ours
(ours: remote-vocabulary split)]`.
Merge: 06's `remote_inventory{placeId}` (profile names+classes+counts,
replacing the 10-name `topRemotes` slice) is a **subset** of 03's
`remote_catalog{placeId}` (profile + graph + shadow + dispatcher merged
with per-entry provenance) — implemented once as `remote_catalog`, with
the profile-only view as its `sources` filter (index traceability:
`remote_inventory` keeps its own Proposed-tools row; see footer tally).
06 D13's verdict is
preserved: `seenInTraffic: 0` is **correct** (shadow paths already
normalized at `src/tools.ts:6040-6043`; no shadow remote is in the profile
inventory) — the fix must not touch the shadow join.
Proposed tools:
- `remote_catalog{placeId, sources?:["profile","graph","shadow","dispatcher"]}`
  — gate: server-side, always listed; behaviour: one merged list with
  per-entry `class/path/direction/sources[]`; owner: `src/tools.ts` over
  `src/multi/*` (profile + graph + shadow stores).
- `dead_remotes` fix (behaviour change, no new tool): count a profile name
  as referenced if it appears as dispatcher arg-0, `SendData` name,
  `WaitForChild` arg, or graph callee in corpus; emit
  `falsePositiveRisks:["dispatcher","subaction"]` caveats when those joins
  are empty; owner: `src/tools.ts` (dead-remote handler) over
  `src/analyze/referenceGraph.ts`.

### B05 — Dispatcher / `SendData` / `Library:Load` layer is invisible to the graph [P0]

— Blocks RE: the game's primary module layer and its entire economy
vocabulary (57 dispatcher names, `ChangeJob`/`GetJobsCompleted` channels,
447 `Library:Load` bindings) exist only as corpus substrings.
Attributions: `[02:Missing (Library:Load resolution), 03:Missing (no
dispatcher-string indexing), 03:Proposed (dispatch action), 04:Bugs (SendData
job verbs invisible), 04:Wishlist (dispatch incl. SendData channels),
04:Proposed (dispatch action, SendData added), 04:Inconsistencies (part —
no cross-track id is B18; SendData opacity is §7 prose, cited here as
evidence)]`.
Merge: 03 and 04 independently proposed the same `dispatch` graph action;
04's version (Fire/Invoke **and** `SendData("Name","Channel",…)`) is the
superset — implemented once. 02's `Library:Load` binding resolution is the
callee-resolution half of the same pass (a `loadedN` local only counts as
dispatcher if its `Library:Load("Network")`/`Library:Load("X")` binding is
resolved), so both ride in this item; the graph's existing
`localCallee:true, confidence:"low"` flagging (preserved as guard W05) is
the on-ramp.
Proposed tool: `reference_graph{action:"dispatch", name?}` — args: absent
`name` = all dispatcher names with counts; behaviour: parse
`loadedN:Fire/InvokeServer("Name",…)` and `loadedN:SendData("Name","Channel",…)`
sites the graph now excludes (98 excluded sites at cap; 222 `SendData`
hits), resolve `Library:Load("X")` bindings, return
name → `[{script,line,method,channel?,argTypes}]`. Gate: server-side (over
stored corpus). Owner: `src/analyze/referenceGraph.ts`, handler in
`src/tools.ts`.

### B06 — Profile folds `GetService` literals into `modules`; `services` stays empty; report §5 derives nothing [P0]

— Wrong results: "modules: 46" mislabels 46 service class names as the
place's modules (real targets `Library`/`Enums`/… absent despite 182/152
inbound refs), and consumers reading either inventory are misled.
Attributions: `[01:Bugs (modules/services folding — headline), 01:Bugs
(report §5 derives nothing), 01:Wishlist (report §5 synthesises from script
prefixes), 01:Proposed (service_profile_map GetService split-out — primary
home B19; fix companion cited here)]`.
Evidence/mechanism (01 §1.2): `src/analyze/sourceAnalyzer.ts:449-455` records
only string/number-literal `require` targets and pushes `GetService("X")`
args into the same `requires` list; the dominant
`require(game.ReplicatedStorage:WaitForChild("Library"))` form (identifier
after `(`) is captured nowhere; `src/analyze/profile.ts:529-541` folds
every requires target into `acc.modules`. `src/analyze/report.ts` §5
consumes only `inventories.services` while §4 of the same report already
computes the by-service histogram from `inventories.scripts`.
Owner: `src/analyze/sourceAnalyzer.ts` (tag `{kind:"service"}` as
`src/analyze/outline.ts:846` already does, or stop folding GetService into
`requires`), `src/analyze/profile.ts` (fold only require targets into
`modules`), `src/analyze/report.ts` (§5 synthesis with a "derived" label).
Stored-service querying itself is B19.

### B07 — Profile "remotes" inventory ingests error strings/UI words; classes and direction lost [P0]

— Wrong results: the 116-string inventory contains 24 non-remotes and 26
sub-action strings with bare-string provenance, 102/116 classes `unknown`,
and no direction — every downstream consumer inherits the noise.
Attributions: `[03:Bugs (profile remotes ingest non-remotes), 03:Missing (no
direction on profile/graph records), 06:Bugs (remote class resolution),
06:Frost-vs-ours (ours: 102/116 unknown classes)]`.
Evidence: inventory includes `'%s' is not a valid RemoteEvent`,
`Tried to bind callback to non-existing RemoteEvent %q` (Network
error-format constants), `Cheese`/`Start`/`Cancel` (UI/sub-action words);
report class split (7/4/3/102) comes from a different discovery inventory
and does not map 1:1 onto the strings (03 §2.5/§7). Direction matters:
inbound-only remotes (`RefreshOrderBoard`, `OvenPizzaReadyAnimation`)
return graph count 0 indistinguishable from absent names (03 Missing —
cited here).
Owner: harvest/profile ingestion in `src/multi/*` (profile store) +
loader discovery classification in `roblox/loader.lua` (class/path/
direction per entry at discovery time); rendering in `src/analyze/report.ts`.
Fix sketch: inventory entries carry `{name, class, path?, direction?}`;
sub-action/argument strings are classified `subaction-of:<parent>` rather
than promoted to remotes; direction recorded from discovery (in/out/bidir
where observable) and surfaced by B04's catalog. No new tool proposed by
any slice for the ingestion half — behaviour fix in the owners above
(`proposal-incomplete` for tooling; the capture fix is fully specified).

### B08 — `remote_template` renders inbound events as `FireServer` replays; no static call-site template exists [P0]

— Dangerous wrong results: replaying a shadow-rendered template fires the
wrong direction with a server-internal Instance argument.
Attributions: `[03:Bugs (template fires inbound backwards), 03:Missing (no
static call-site template tool), 03:Proposed (remote_template source
extension)]`.
Evidence: `remote_template{limit:5}` rendered
`RefreshOrderBoard:FireServer({nil,nil,nil,nil})` and
`OvenPizzaReadyAnimation:FireServer(__INSTANCE("ImageLabel",…))` for
recorded `in` events — method derived from class only, direction ignored,
yet the `fireCode` field invites replay (03 §4). Conversely the correct
template source for outbound remotes (static call sites) is unexposed:
`reference_graph` gives `argTypes` (`expr` for most args) but no rendered
call, forcing hand-harvested corpus snippets (~140 queries in 03).
Proposed tool (extension): `remote_template{remote, source:"corpus"|"shadow"}`
— corpus mode renders the most common static call shape (literal args
verbatim, `expr` args as named placeholders from snippet variables);
shadow mode renders inbound groups as `OnClientEvent` handlers, **never**
`FireServer`. Gate: server-side. Owner: shadow template builder in
`src/multi/*` + `src/analyze/referenceGraph.ts`. Interim guard (no code):
treat every current shadow template as a listener snippet, not a fire
instruction (index §3).

### B09 — No corpus read-by-path: no `scripts_corpus_read` / `scripts_corpus_list` [P0]

— Blocks RE: every slice reconstructed files from line fragments (~40
probes in 04 alone), leaving guard lines INFERRED that one read would settle.
Attributions: `[03:Missing (no corpus read-by-path; `scripts_get{path,offset}`
sketch), 04:Missing (corpus read/list — "the recurring blocker"), 04:Wishlist
(corpus_read/corpus_list), 04:Proposed (re-proposed unchanged), 06:Bugs
(search returns lines, not files — path-scoping half is B11), 06:Missing
(corpus path enumeration/per-script read), 06:Wishlist (corpus read),
06:Proposed (scripts_corpus_list; scripts_corpus_read)]`.
Merge: four naming variants are one tool pair — 03's `scripts_get{path,offset}`
(a **Missing**-subsection sketch, not a Proposed bullet) and 06's
`corpus_list`/`corpus_read` shorthand merge into 06/04's
`scripts_corpus_list` + `scripts_corpus_read` (04 explicitly re-proposes
03/06's spec unchanged; Proposed-index accounting counts only the 04+06
Proposed bullets — see footer tally). Path-scoped *search* (B11) and ±N context (B13)
are separate asks layered on the same corpus index.
Proposed tools:
- `scripts_corpus_list{placeId, pathPrefix?}` — gate: server-side, always
  listed (no client); lists corpus paths + sizes from the corpus index;
  owner: `src/tools.ts` over `src/multi/*` corpus.
- `scripts_corpus_read{placeId, path, offset?, limit?}` (bounded
  `maxChars` per 06) — gate: server-side; returns one stored source (or a
  line window); owner: `src/tools.ts` over `src/multi/*` corpus.

## P1 — major friction / cost

### B10 — Graph `script` empties are ambiguous; `WaitForChild` requires under-extract [P1]

— Major friction shading into wrong empties: `ok:true, calls:[], requires:[]`
cannot distinguish not-loaded (cap), loaded-with-no-edges, or not-in-corpus;
and dynamic `require(…:WaitForChild("X"))` targets emit `targetKind:"unknown"`.
Attributions: `[02:Bugs (script empties ambiguous), 02:Inconsistencies
(three totals 956/981/982 — reconciliation half is B02/B27), 06:Bugs
(requires under-extraction half of the composite graph bullet; cap half is
B02)]`.
Evidence: `script{MainModule}` at default → both empty; at `limit:1000`
requires appear (`Debug`/`Enums`/`_AssetInfoTypes`/`Library`) but calls stay
`[]`; `LocalMain` empty at both caps (02 §1.2/§5) — plausibly all
`loaded*`/child sites, unprovable from the payload. Frost's
`decompile_failed` accounting (06) shows the honest shape: name the failure.
Owner: `src/tools.ts` (`reference_graph` script action),
`src/analyze/referenceGraph.ts` (resolver pass mapping
`WaitForChild("X")` expressions to module nodes; the `Library:Load`
binding half is B05).
Fix sketch: script action echoes `loaded:true|false`, `inCorpus:boolean`;
WaitForChild string args resolve to `targetKind:"path"` where the instance
is statically pinned by the corpus path of the requiring script.
Gate: existing `reference_graph` gate (server-side over the stored corpus)
— behaviour fix to the existing `script` action, no new tool.

### B11 — Corpus search has no path axis: path queries silently return zero; no `pathPrefix` scoping [P1]

— Major cost + one confident-zero trap: `PizzaToolLocal` (in dozens of
paths) returns `totalHits:0`; every query scans all 4,694,347 B with no way
to ask "only WorkTool / only Enums".
Attributions: `[02:Missing (path-filtered corpus search), 02:Wishlist
(pathPrefix + caseSensitive — case half is B22), 04:Bugs (content search
cannot search paths — silently), 04:Missing (path-scoped search), 06:Bugs
(no path scoping), 06:Wishlist (path-scoped search)]`.
Merge: 02/04/06 independently ask for the same filter; the silent-zero
path-query trap (04) merges in as its correctness half — a `path:`-shaped
query must either filter paths or return a typed caveat that search is
content-only, never a bare zero.
Proposed tool (extension): `scripts_search_corpus{query, placeId, mode,
pathPrefix?}` — gate: server-side (existing tool's gate); owner:
`src/tools.ts` over `src/multi/*` corpus search. Default behaviour
unchanged (02 wishlist condition).

### B12 — Duplicate clones flood every result set; no distinct-script collapsing [P1]

— Major cost paid by every slice: StarterGui/PlayerGui twins (~2× tokens)
plus `[nil-parented]` per-player floods (397…897-hit lists dominated by
copies), inflating counts like `ChangeFace` 50 ≈ 1 distinct script.
Attributions: `[02:Wishlist (deduped-clone view), 04:Bugs (duplicate copies
flood result sets), 04:Wishlist (distinct-script collapsing, shared with
B13 context half), 04:Context economy (twins ≈2× tokens)]`.
Evidence: slice 04's `LocalPlayer:WaitForChild` probe (limit 30) returned
30/30 nil-parented duplicates, zero data-field hits; `Cashier` 37 hits =
twins; `RefreshJobsCompleted` 15 hits ≈ 3 scripts (04 interview).
Owner: `src/tools.ts` over `src/multi/*` corpus search + graph result
shaping (`src/analyze/referenceGraph.ts`).
Fix sketch: `dedupe:"distinct"` option collapsing path-normalised clones
(StarterGui↔PlayerGui twins, `[nil-parented]` per-player copies) to one
representative + `copies:N` echo; counts in graph summaries state distinct
vs total. Gate: server-side.

### B13 — No ±N hit context and no corpus-source outline for stored files [P1]

— Major cost: reconstructing `WorkTool` gates took five fragment probes and
still left predicates unorderable; `script_outline` is gated on a live scan
and cannot serve harvested sources at all.
Attributions: `[02:Bugs (no corpus-source outline on stale surface),
02:Missing (corpus outline/read tool), 04:Bugs (no context window around
hits), 04:Wishlist (context lines, shared with B12), 04:Proposed
(corpus_read/list — B09; context/outline halves here)]`.
Merge: `corpus_outline` (02) and ±N context (04) are distinct asks over the
same stored sources; the read primitive itself is B09.
Proposed tools:
- `corpus_outline{placeId, path}` — gate: server-side, always listed (no
  client); behaviour: source-analyzer view over stored source (top-level
  locals, require edges with targetKind, remote call sites, first/last
  lines); owner: `src/tools.ts` over `src/multi/corpus.ts` +
  `src/analyze/sourceAnalyzer.ts`.
- `scripts_search_corpus{…, contextLines?:number}` extension — gate:
  server-side; owner: `src/tools.ts` over `src/multi/*`.

### B14 — Harvest run record is lost with the client; no `harvest_status`; bulk pacing has no guidance [P1]

— Major cost: a 17-minute harvest completed server-side while its
manifest/summary died with a cancelled HTTP client; reconstructing counts
cost profile-history + disk forensics. (Pacing half ranked P2 as B34 —
general ergonomics only; the bootstrap ban was externally caused.)
Attributions: `[00:Bugs (harvest response lost; work continued blind),
00:Proposed (harvest_status), 06:Missing (harvest run record), 06:Proposed
(harvest_status re-proposed), 06:Frost-vs-ours (part — cap is B02)]`.
Evidence: dispatch cancelled ~1 min in; server drained at 16:57:16Z with
956 profile scripts; manifest/summary ids unrecoverable client-side —
durable ids are only the profile file + corpus index (00 §6). Sibling
02/03/04/06 workedarounds (profile history, disk counts) are the cost receipt.
Proposed tool: `harvest_status{placeId}` — args: `placeId`; gate:
server-side; behaviour: last harvest id/time, per-place script/source
counts, corpus bytes, truncated-prefix list, queryable after the fact
without re-running; owner: `src/tools.ts` over `src/multi/corpus.ts` +
profile store (`src/analyze/profile.ts`).

### B15 — `executor_status` / `executor_capabilities` are context-hostile; no `summaryOnly` shape [P1]

— Major cost on the most-called diagnostic tools: full 137-key capability
matrix + 20 `recentLogs` (incl. prior-day multi-hundred-char saveinstance
blobs) + 30-entry `auditTail` to answer "nobody is attached" (~10–20 KB
per check, re-paid in 01).
Attributions: `[00:Context economy (executor_status hostile; capabilities
full map), 00:Missing (part — freshness dance is B01/B18), 01:Missing (no
summaryOnly on executor_status), 01:Inconsistencies (offline payload bloat),
01:Context economy (worst offender, re-evidenced), 01:Wishlist
(summaryOnly fields), 01:Proposed (executor_status summaryOnly shape)]`.
Merge: 00's context-economy ask and 01's Missing/Wishlist/Proposed are the
same shape requested twice; proposed once here. `executor_tools_status{summaryOnly:true}`
is the working model (guard W01).
Proposed tool (shape extension, no new tool): `executor_status{summaryOnly:true}`
→ `{attached, clients, protocol, capabilitiesPresentCount, scannedAt}`;
likewise `executor_capabilities` gains `missing[]` + `presentCount` +
optional `presentKeys?` filter instead of the full 137-key map. Gate:
server-side (existing tools' gates). Owner: `src/tools.ts` handlers over
`src/bridge.ts` state + `src/capabilities.ts` scan cache.

### B16 — Profile/report/coverage payload shapes: 7 MB full vs inventory-stripped compact; no projections [P1]

— Major cost: reading a 116-string list costs a ~6.4 MB payload, while
`shape:"compact"` strips exactly the inventories service questions need;
the missing middle shapes were worked around by in-call aggregation.
Attributions: `[01:Bugs (compact strips inventories), 01:Context economy
(full 7 MB vs compact overshoot; report section noise; coverage 120-cell
firehose), 03:Context economy (profile get ~6.4 MB for 116 strings;
compact topRemotes samples error-strings), 04:Context economy (WorkTool
script-action multi-KB list; remoteNames-only projection ~10%), 06:Inconsistencies
(profile get: counts + 10 topRemotes only — full-inventory half is B04)]`.
Merge: one defect class — no field/section projection on stored-profile
surfaces — with four concrete shapes requested: `fields:["inventories.remotes"]`
projection (03), `shape:"inventories-summary"` = counts + per-service
prefixes + samples (01), report `sections:[…]` selective rendering (01),
`coverage_report{verdictsOnly:true}` (01), graph `remoteNames`-only
projection (04). Implemented as one projection convention, not five tools.
Owner: `src/tools.ts` (profile/report/coverage/graph handlers),
`src/analyze/profile.ts`, `src/analyze/report.ts`, `src/analyze/coverage.ts`.
Gate: server-side (stored data). No new tool name proposed by any slice
for the projections themselves (`proposal-incomplete` as a tool; the
shapes above are the spec) — `remote_inventory`'s profile-list half is B04.

### B17 — Attach scan and dispatch scan disagree; capability gating flaps [P1]

— Wrong-results risk: the cached attach scan listed `getrunnablescripts`
missing (7 missing) seconds before the dispatch scan reported it present
(137 present, 6 missing); consumers gating on the cached scan can wrongly
disable a tool until the next scan.
Attributions: `[00:Bugs (attach vs dispatch disagreement), 00:Wishlist
(shared cached result, monotone scannedAt), 00:Inconsistencies (part —
Frost#9451 identity is B18)]`.
Owner: capability scan caching on the bridge/loader scan path —
`src/capabilities.ts` + `src/bridge.ts`, scan producer in
`roblox/loader.lua`. Fix sketch: one cached scan shared by attach and
dispatch with monotone `scannedAt` (present→missing flapping impossible
without a fresher scan); scan-timing wobble surfaced as a caveat, not a
silent flip. Gate: n/a (behaviour fix to existing tools).

### B18 — No `loader_freshness` / `client_correlate`: freshness and cross-track identity need manual joins [P1]

— Major friction: telling "loader old vs MCP old vs handler missing" cost
~6 calls and still yielded no Epic-handler verdict; Track A↔Track B
correlation (pid 31004 vs `Frost#9451`, identity `8` vs `#9451`) was done
by hand across placeId+jobId+player.
Attributions: `[00:Bugs (stale masquerade — diagnosis half; catalog half is
B01), 00:Missing (no loader-freshness tool; no cross-track correlation id),
00:Wishlist (staleness banner in executor_status), 00:Proposed
(loader_freshness; client_correlate), 00:Inconsistencies (Frost#9451 vs
identity 8), 04:Inconsistencies (no cross-track id — third payment),
06:Missing (cross-track correlation id)]`.
Merge: `loader_freshness` covers 00's Missing + Wishlist-banner +
Bugs-masquerade diagnostic halves; `client_correlate` covers both
correlation-id bullets (00, 04-via-06, 06) plus the identity-string
inconsistency. B01 keeps the catalog-freeze half only.
Proposed tools:
- `loader_freshness{}` — args: none (optional `client`); gate: server-side,
  always listed; behaviour: bridge protocol, served-loader version/size/hash,
  attached loader's reported protocol + handler-set hash for key job kinds,
  MCP registered-tool count + dist watermark (incl. the one-line staleness
  banner naming the serving path); owner: `src/tools.ts` over `src/bridge.ts`.
- `client_correlate{}` — args: none; gate: server-side over host process
  listing (win32-only host surface — typed `unsupported_platform` elsewhere
  per repo rule 4); behaviour: joins bridge clients with host-visible
  Roblox processes (pid/title/place where available); owner: `src/tools.ts`
  over `src/host/*`.

### B19 — No stored service map / histogram / tree: service questions need hand re-derivation [P1]

— Major cost: "which services, how much under each" required fetching the
956-string inventory and recomputing prefixes by hand; "instances by class"
has no stored answer at all, and a dead client leaves Workspace content
permanently unanswerable stored-side.
Attributions: `[01:Missing (no server-side service-map query; no stored
class histogram/instance tree; no persisted traversal shortcut), 01:Proposed
(service_profile_map; profile_histogram), 01:Bugs (part — script rows carry
no class/size; schema half here, report-rendering half in B06/B27)]`.
Merge: the GetService split-out fix companion lives in B06; the query/
persistence tools proposed here are the separate consumer half. Stored
tree/histogram ingest at harvest/dump time is the persistence half of
01's "traversal cost has no stored shortcut" (live `instance_tree` has a
10 s cache and dies with the client).
Proposed tools:
- `service_profile_map{placeId, groupNilParented?:boolean}` — gate:
  server-side, always listed (no client); behaviour: per-service script
  counts, top-children histogram per service, nil-parented roll-up,
  GetService-literal list labelled as such (split out of `modules`), never
  fabricates classes; owner: `src/tools.ts` over `GameProfileStore`
  (`src/analyze/profile.ts`), rendering in `src/analyze/report.ts`.
  (Depends on B06's analyzer split for clean labels.)
- `profile_histogram{placeId}` — gate: server-side; behaviour: persisted
  class/service histogram ingested at harvest/dump time from the live
  `class_histogram` job when available, `{stored:false}` typed miss
  otherwise; owner: `src/tools.ts` + profile store inventories
  (`src/analyze/profile.ts`, new `histogram` kind). Script-row class/size
  capture at ingest (01 Bugs) is the schema companion in the same files.

### B20 — No per-remote dossier join; `game_brief` advice hides the dispatcher economy [P1]

— Major cost: joining 03's remote names to 04's systems re-paid ~15 per-name
searches because no view combines graph sites + corpus snippets + shadow
schema; worse, `game_brief`'s `startHere` ("Shadow-capture ChangeFace")
never mentions the 57-name dispatcher economy, so a brief-only reader
misses every purchase.
Attributions: `[03:Inconsistencies (game_brief headline/startHere blindness),
04:Missing (cross-slice correlation primitive / remote_dossier), 04:Wishlist
(remote_dossier one-call join)]`.
Merge: the dossier is the per-element join that B04's catalogue (all
remotes, provenance only) does not provide — catalogue = index, dossier =
detail page. `game_brief` fix rides along: headline counts and `startHere`
must name dispatcher/SendData vocabularies when the graph's excluded-local
caveat is non-empty.
Proposed tool: `remote_dossier{name}` (04's name; args sketch: remote name
or dispatcher string) — gate: server-side; behaviour: graph call sites +
corpus snippets + shadow schema + profile/catalogue entry for one remote
in one call; owner: `src/tools.ts` over `src/multi/*` + `src/analyze/*`.
Brief rendering owner: `src/analyze/brief.ts`.

### B21 — Save-data inference tooling absent; shared/server code indistinguishable from client code [P1]

— Major friction: "which client-visible fields are server-persisted?" has
no surface — 04's persistence table cost ~12 probes with every label but
the store names INFERRED — and shared-module (`Enums`) DataStore lines
return with no run-context tagging, forcing the central client/server
boundary to be guessed from semantics.
Attributions: `[04:Bugs (shared/server-context indistinguishable),
04:Missing (save-data inference tooling), 04:Wishlist (run-context tagging),
04:Proposed (datastore_surface; players_snapshot field extension)]`.
Merge: run-context tagging (04 wishlist) is the metadata half of the Bugs
bullet; `datastore_surface` is the extractor; the `players_snapshot`
extension is the live-diff half (parked L9 needs exactly these fields).
Proposed tools:
- `datastore_surface{placeId}` — gate: server-side static extractor over
  the corpus; behaviour: `GetDataStore(<literal>)` names + test/prod
  companions, `*DataStoreError` inbound remotes, `GetPlayerInfo`-shaped
  load-verdict invokes, `Moneyz`/attribute candidates — emitted as
  *candidates* with an explicit "persistence unproven without live diff"
  caveat; owner: `src/tools.ts` over `src/multi/*` corpus.
- `players_snapshot` field extension (existing Epic-1 tool, absent on the
  stale 140 surface) — args: existing snapshot args; gate: the tool's
  existing `TOOL_REQUIREMENTS` entry in `src/probe/requirements.ts`
  (client-job; unchanged by this extension); behaviour: per-player
  `Moneyz`, replicated attributes (`Quick*`…), custom Value children in
  the field set; owner: `src/tools.ts`, loader handler in
  `roblox/loader.lua`.
- Run-context tagging (behaviour fix, no new tool): corpus metadata marks
  lines/scripts client/shared/server-guarded where statically provable;
  owner: `src/multi/*` corpus indexing + `src/analyze/sourceAnalyzer.ts`.

### B22 — Exact-symbol search ergonomics: substring is case-insensitive, not word-bounded [P1]

— Major cost for RE's core method: `local UI =` matched `local ui = nil`;
`local UI` returned 137 `UIEvents`/`UIListLayout` hits needing manual
filtering on every exact-symbol hunt (the seed-trap verdicts paid this).
Attributions: `[02:Bugs (case-insensitive, not word-bounded), 02:Wishlist
(caseSensitive — pathPrefix half is B11), 02:Context economy (local UI /
PlayerGui noise — dedupe half is B12)]`.
Proposed tool (extension): `scripts_search_corpus{…, caseSensitive?:boolean,
wordBoundary?:boolean}` — defaults unchanged; gate: server-side (existing
tool's gate); owner: `src/tools.ts` over `src/multi/*` corpus search.
Exact-token mode is the alternative sketch in 02; flags are the smaller change.

### B23 — Detached gating asymmetry: `instance_tree` advertises enabled with no client [P1]

— Wrong promise: while detached (`authoritativeKey:null`),
`services_inventory`/`class_histogram` correctly report disabled but
`instance_tree` reports `enabled:true` (`kind:"client-job"`) — calling it
can only fail `client_offline`.
Attributions: `[01:Bugs (gating asymmetry while detached), 01:Wishlist
(uniform client-job gating + no_client_attached reason)]`.
Owner: dynamic-listing/gating in `src/tools.ts` with per-tool requirements
in `src/probe/requirements.ts` (every new/changed gating rule needs its
`TOOL_REQUIREMENTS` entry — repo rule 2). Fix sketch: uniform
`enabled:false` + reason `no_client_attached` for every `kind:"client-job"`
tool when no authoritative scan/client exists; `instance_tree` included.
Gate: the dynamic-listing gate itself (`src/probe/requirements.ts`
`TOOL_REQUIREMENTS` per tool) — behaviour fix to existing tools, no new tool.
Also see stored-tree persistence in B19 (the offline answer to the same need).

### B24 — Frost-side inventory truncation is silent (401-item cap) [P1, external]

— Major cost *when Frost is the cross-check track*: `list_remotes{limit:1000}`
→ `found 1675`, 401 delivered (tree-order-biased page: 30 distinct names,
`Detector` ×273); `list_game_scripts` has no `found`/`truncated` field at
all — the cap is provable only by summing disjoint filtered queries
(253+122+75+116 = 566 > 401, 06 D15).
Attributions: `[06:Frost-vs-ours (silent 401-item cap — "worst Frost defect
for inventory work")]`. Not in the canonical seven subsections; harvested
from 06's extra subsection per the coverage table.
Owner: **external** (Frost MCP server; no repo file can fix its cap) —
track in `docs/*` (this backlog + 06 §4). Repo-side mitigation: our corpus/
profile/catalogue surfaces (B04, B09, B19) are the durable alternative;
cross-check methodology in index §7 already routes around the cap with
filtered queries. `proposal-incomplete` for a tool fix (none proposed
repo-side); the workaround spec is: always filter before listing, treat
unfiltered pages as samples, never as inventories.

## P2 — nice-to-have / hygiene

### B25 — First-call shim session loss surfaces a raw transport error [P2, external harness]

— Friction, self-healing: the first `executor_status` of a session threw
`{"code":-32001,"message":"Session not found"}` (`"shim":true`); the immediate
retry succeeded. Expected: the shim owns session (re)creation transparently.
Attributions: `[00:Bugs (first-call shim session loss)]` (the catalog-freeze
half of 00's Bugs is B01; this bullet is distinct — transient, retryable).
Owner: **external** harness Code Mode shim — track in `docs/*`; no repo-side
fix exists (`src/server.ts` session handling cannot prevent a shim-side
session expiry). Repo-adjacent mitigation only if the shim ever routes
through this server's Streamable HTTP session layer: opaque-retry guidance
in `docs/*`. `proposal-incomplete` (no tool proposed by any slice).

### B26 — `game_info` envelope ergonomics; healthy-shaped empty `executor_status` hides the actionable signal [P2]

— Polish: scalars wrap in `{trusted:false, source, publisher, data}`
envelopes (`jobId`, camera fields) while `placeId`/`gameId`/`playerCount`
are plain, forcing defensive unwrapping; and pre-refresh `executor_status`
returns `ok:true` with no clients/null capabilities while the actionable
"paste the loader" hint lives in less-obvious `bridge_attach`.
Attributions: `[00:Inconsistencies (game_info envelopes), 00:Inconsistencies
(ok:true empty status vs bridge_attach hint), 00:Wishlist (plain-scalar
mode), 01:Inconsistencies (offline ok:true empty shape)]`.
Proposed tool (extension): `game_info{shape:"plain"}` — args: existing +
`shape?`; gate: existing tool's gate (client-job via
`src/probe/requirements.ts`); behaviour: plain scalars alongside/instead of
envelopes; owner: `src/tools.ts` game-info handler + `roblox/loader.lua`
job producer. Status discoverability: `executor_status` summary shape (B15)
should carry `attached:false` + the loader-attach hint inline — no new tool.

### B27 — Profile self-contradictions: constants off-by-one, `scannedBytes` delta, script-universe drift, empty `meta` [P2]

— Hygiene that erodes trust in otherwise honest surfaces: report §2 prints
`strings 9999` vs store/history `10000`; corpus `scannedBytes` 4,694,347 vs
disk 4,692,827 B (Δ1,520); script totals 956 (profile) / 981→982 (files) /
graph 982 at `limit:1000` unreconciled in any payload; profile `meta:{}`
never stamps clientKey/jobId/harvest-id/dist-watermark provenance the
store can carry (`src/analyze/profile.ts:680-684`).
Attributions: `[00:Inconsistencies (part — counts surface is B01),
01:Bugs (constants count disagrees by one), 01:Inconsistencies (meta empty;
scannedBytes delta), 01:Wishlist (meta.provenance stamp), 02:Inconsistencies
(three graph totals), 06:Inconsistencies (956 vs 982, Δ26)]`.
Owner: `src/analyze/report.ts` (summary rendering — likely a dedupe the
history path doesn't apply; unconfirmed per 01), `src/analyze/profile.ts`
(meta stamp at ingest + constants accounting), `src/multi/*` corpus index
(`scannedBytes` definition). Fix sketch: one accounting definition per
number, echoed identically by history/report/disk; ingest stamps
`meta.provenance{clientKey, jobId, harvestId, distWatermark}`.
Gate: existing server-side gates of the profile/report/corpus tools —
behaviour fix to existing surfaces, no new tool.
Note the 01 §5 caveat is preserved: whether `inventories.services` was ever
meant to be filled by `game_dump`'s live section is UNKNOWN — B06/B19 fix
the provable half (this tree's harvest path never writes it).

### B28 — `remote_schema` presentation: mutating-tier warning on a pure read; `recentCalls` bloat [P2]

— Polish: the no-arg stored-store read returns a
`confirmationTier:"mutating"` warning ("changes game/client/host state")
that is false for that path, and embeds 20 `recentCalls` per remote where a
summary (samples/confidence) suffices for catalogue work.
Attributions: `[03:Inconsistencies (mutating tier on pure read),
03:Context economy (remote_schema recentCalls bloat)]`.
Owner: `src/tools.ts` (`remote_schema` handler; tiering in
`src/security/confirmation.ts`) over `src/multi/*` shadow store.
Fix sketch: tier the stored-read path as read-only (or omit the warning
when no client job is dispatched); summary shape by default,
`recentCalls` on request. Gate: existing tool's gate, unchanged.

### B29 — Schema learners don't flag multi-shape callees [P2]

— Polish with a correctness edge: `BuyPresentCoins` has two client call
shapes (`(nil,v)` at `BuyPresent:33` vs 1-arg at `PresentMenu:127`) that
only side-by-side corpus reading reveals; parked H5 exists precisely
because no tool surfaces the split.
Attributions: `[03:Inconsistencies (BuyPresentCoins two call shapes)]`.
Owner: `src/analyze/referenceGraph.ts` (schema inference over call sites) +
`src/multi/*` shadow schema store. Fix sketch: per-remote `shapes:[…]`
list in schema/graph output when argCount/argTypes disagree across sites,
with site citations. This is a game-side inconsistency surfaced honestly,
not a game bug — the ask is tooling visibility. Gate: server-side.

### B30 — Graph caveat boilerplate repeats verbatim; unfiltered `requires` returns clone-ordered edges [P2]

— Polish: every `reference_graph` response repeats the same two caveat
strings (~250 chars × ~140 calls ≈ 35 KB in 03 alone), and no-path
`requires` returns corpus-order edges starting with `[nil-parented]`
Animate clones — the least interesting slice first.
Attributions: `[03:Context economy (caveat repetition), 02:Context economy
(requires ordering/clone-first)]`.
Owner: `src/tools.ts` (`reference_graph` handler), `src/analyze/referenceGraph.ts`.
Fix sketch: `caveats:false` option or stable caveat-ids with a one-time
legend; aggregated-by-target `requires` shape (target → count/sites)
alongside the raw edge list. Gate: server-side. (Cap caveats themselves
are B02 — this item is only their repetition cost.)

### B31 — Coverage totals flip 89↔119 on scan presence; distinguishing caveat is easy to miss [P2]

— Polish: `coverage_report` without a scan reports 89 covered / 30 gated /
1 impossible (`clientKey:null` + one caveat string); the bootstrap
`game_dump` with the Frost scan reported 119/1. Both honest, read as
contradictions. The matrix is place-independent research data
(`src/analyze/coverage.ts`) — it bounds what *could* be observed, never
what *was* observed for 192800; citations must say which flavour.
Attributions: `[01:Inconsistencies (coverage flip), 01:Context economy
(coverage firehose — projection half is B16)]`.
Owner: `src/analyze/coverage.ts` + `src/tools.ts` coverage handler.
Fix sketch: headline always carries the flavour label
(`research-verdicts` vs `capability-effective`) and `clientKey` is a
first-class field, not caveat prose. Gate: existing `coverage_report`
gate (server-side research data) — behaviour fix, no new tool.
`verdictsOnly` projection itself is B16.

### B32 — Table-shaped constants unreachable: no constants-mode grouping; roster/enum surfaces disagree [P2]

— Polish: `mode:"constants"` returns flat string constants, so table data
(`OrderNameToIndex`, `DataStoreNames` contents, `CustomerStates` contents,
numeric job ids where only `Supplier=1`/`Pizza Boxer=106` fragments were
retrievable) stays line-fragment-bound; the three job-roster surfaces
(PlayerList fallback 7 incl. Manager/On Break, ChooseJob difficulty table
5, ChooseJob list +House) never state a union, and `changeJob` gating shape
varies by site (Logo check at `WorkTool:892` only) unresolvably without reads.
Attributions: `[04:Inconsistencies (three roster surfaces; changeJob shape
varies; Supplier=1 in two Enums tables), 04:Missing (constants-mode grouping)]`.
Owner: `src/multi/*` corpus search (constants mode) + `src/tools.ts`;
the read primitive that ultimately settles contents is B09. These are
game-data inconsistencies (rosters/tables genuinely differ) — the MCP ask
is grouped presentation (`groupByTable`/table-aware constants view), not
game fixes. Gate: server-side.
### B33 — External-tool ergonomics bundle: Frost logs/`max_chars`/spy-read errors; `hive_cells` firehose [P2, external]

— Polish on surfaces outside this repo, harvested because RE work pays
them: `frost_status` appends ~2 KB of repeated dropped-event/heap log noise
to identity questions (00, 06); Frost `get_script_env` returns the whole
function map with no key filter (06); Frost `decompile_script` hard-fails
on `LocalMain` (HTTP 400 control-flow) and `search_scripts` then reports
`decompile_failed:2` (recoverable via env introspection — guard W13);
Frost `max_chars` is approximate (`800` → 1,036 chars incl. header; large
values uncapped, so full reads work); Frost `remote_spy{action:"read"}`
errors instead of returning empty state; `hive_cells{epic_id}` returned
~20 KB of cell JSON to learn four slice titles (needs a `fields`
projection — a swarm-tool ask, tracked here, owned outside the repo).
Attributions: `[00:Context economy (frost_status log appendage),
06:Context economy (hive_cells fields; frost_status log; get_script_env
unfiltered), 06:Frost-vs-ours (LocalMain decompile failure; max_chars
approximate; remote_spy read errors)]`.
Owner: **external** (Frost MCP + swarm tools) — track in `docs/*`.
Repo-side note only: our loader-side env introspection equivalent, if/when
exposed, belongs in `roblox/loader.lua` job kinds with
`src/probe/requirements.ts` gating — **proposal-incomplete** (no slice
proposed a tool here; Frost's `get_script_env` is listed as a guard, W13,
not as a request to clone it verbatim). No `src/` owner is accountable for
the Frost behaviours above.

### B34 — Bulk harvest has no pacing/scoping guidance in its surface [P2]

— Ergonomics only (explicitly *not* a claim about the bootstrap ban,
which the user confirmed was external/unrelated): one default
`scripts_harvest` decompiled ~956 scripts in ~17 min with no
rate/volume knob beyond `maxScripts`/`concurrency`/`timeBudgetMs`, no
`pathPrefix` scoping by default, and a description that says only
"bounded; resumable".
Attributions: `[00:Bugs (bulk decompile volume, general-risk discussion —
run-record half is B14)]`.
Owner: `scripts_harvest` description/defaults in `src/tools.ts`, scoping
in `src/multi/*` harvest path. Fix sketch: description names scoping/
pacing for large places; optional `pathPrefix` + pacing defaults suggested
(not silently imposed). Gate: existing tool's gate. Record-keeping half
(`harvest_status`) is B14 — this item is guidance only.

### B35 — Semantic mode relevance junk on system queries [P2]

— Polish: `"oven bake pizza cooking timer ready"` surfaced only
`TimerEnum` error strings; `"save player data load profile autosave"`
surfaced `Library:Load("Utility")` noise — for server-side-system
questions semantic mode spent context without signal, while substring
zero-hit proofs were the highest-value economy tool (guard W03).
Attributions: `[04:Context economy (semantic junk on timer/autosave queries)]`.
Owner: `src/multi/*` corpus search (semantic/TF-IDF ranking),
`src/tools.ts` handler. Fix sketch: none fully specified by any slice —
**proposal-incomplete**. Candidate directions for the owner to evaluate:
down-weight error-string constants in semantic scoring; report
`matchedTerms` coverage so a no-signal ranking is visibly empty rather
than junk-filled. Defaults for substring mode must not change (02's
condition, B11/B22).

## Worked well — regression guards (keep; not backlog work)

Each guard is labelled **Priority: Keep (P2-no-change)** — excluded from
the B-item totals above so guards are never counted as work. Break these
and the epic's method breaks with them.

- **W01 — Summary-first orientation tools are tiny and exact.**
  Priority: Keep (P2-no-change). `executor_tools_status{summaryOnly:true}`
  flipped 77→140 in one small payload (00 Context, 01 Context);
  `tool_search` answered existence+enablement+kind+`totalRegistered` in
  one call (01 Context); `game_brief` headline+counts+entryPoints is the
  right orientation density (01 Context, 06 Worked well) and its
  `roblox_place_info` place-title resolution holds (01 Worked well,
  MB-20 behaviour); `dead_remotes`
  summary block is tiny (06 Context). Attributions:
  `[00:Context, 01:Context, 01:Worked well (part), 06:Context, 06:Worked well]`.
  Guard for B15/B16: new summary shapes must stay this small.
- **W02 — Honest typed degradation; no fabrication, ever.**
  Priority: Keep (P2-no-change). Pre-refresh timeouts name the job and
  likely cause; corpus/graph return typed `no_corpus`; profile report says
  "no data" instead of inventing services; coverage prints its no-scan
  caveat; shadow returns the 3-remote truth instead of 113 fabricated
  schemas. Attributions: `[00:Worked well, 01:Worked well, 02:Worked well,
  03:Worked well, 04:Worked well (part)]`. The failures in B01–B35 are
  silence about caps/projections, never invention — keep it that way.
- **W03 — Corpus counters certify completeness and zeroes.**
  Priority: Keep (P2-no-change). `totalHits`/`truncated`/`limitClamped`/
  `scannedBytes`/`scanTruncated` on every mode made absence claims auditable
  (`Trade`/`Wage`/`GetAsync`/`leaderstats` 0-hit proofs; seed-trap zeros)
  and per-name `limit`≥hits with `truncated:false` certifies a complete
  evidence unit in one field. Attributions:
  `[02:Worked well, 03:Context, 03:Worked well, 04:Context, 04:Worked well,
  06:Worked well]`. Contrast standard for B02/B03 (search honesty vs graph
  silence) — B03's fix is literally "make graph counts mean what search
  counts mean".
- **W04 — Semantic discovery lands entry/GUI files first-try.**
  Priority: Keep (P2-no-change). Paycheck cash-out (`GuiTop.Paycheck.Paycheck:26`),
  ChooseJob top hits (47.8 job query; 39.5 GUI query) with exact lines.
  Attributions: `[02:Worked well, 00:Worked well (part — Frost notes are W08)]`.
  Known cost (twins double-listed) is B12, not a reason to drop the mode.
- **W05 — Graph remote/script queries return call-site-level evidence,
  including flagged local callees.**
  Priority: Keep (P2-no-change). One call per remote/script gave
  script/line/method/callee/argCount/argTypes tying GUI surfaces to
  remotes (Dialog, GivePaycheck); `localCallee:true, confidence:"low"`
  flags with literal first-arg types made the dispatcher pattern provable
  without reading raw source — the on-ramp for B05's dispatch view.
  Attributions: `[01:Worked well (ChangeFace/98-local-callee caveats),
  02:Worked well, 03:Worked well, 06:Context]`.
- **W06 — One-step loader refresh and attach hints.**
  Priority: Keep (P2-no-change). Single loopback `HttpGet` refresh (288 ms,
  first try) → `MCP LIVE` banner → bridge attached ~4 s later with scan
  cached; `bridge_attach` hint names the exact remedy (URL + protocol);
  `wait_for_client{requireReady:true}` returned immediately when ready.
  Attributions: `[00:Worked well]`.
- **W07 — Capability scan breadth (Frost 3.8.10).**
  Priority: Keep (P2-no-change). 137 present APIs, only 6 missing —
  decompile/bytecode/hook/input surfaces all available downstream.
  Attributions: `[00:Worked well]`. External-surface fact; re-verify on
  any executor upgrade before relying on it (index §7 step 2).
- **W08 — Frost persisted game notes carry prior-session facts.**
  Priority: Keep (P2-no-change). `get_game_notes{192800}` returned the
  2026-12-12 PizzaFarmV2 cash-out/supplier note and the 2026-12-18
  loader-delivery/`HttpGet` ~256 KB stall note (≤64 KB slices) at zero
  live cost, identically across sessions. Attributions:
  `[00:Worked well, 06:Worked well]`. External guard.
- **W09 — Harvest data survives client death; profile history salvages
  provenance.**
  Priority: Keep (P2-no-change). Corpus sink + profile ingestion kept
  landing ~15 min after the HTTP client was cancelled, ending in a
  coherent 956-script profile; `action:"history"` + brief trend
  (937→956, remotes pinned at 116) reconstructed what the lost response
  could not. Attributions: `[00:Worked well, 01:Worked well]`. (The
  missing run *record* is B14 — the data-survival half is the guard.)
- **W10 — `game_dump` partial degradation returns stored sections.**
  Priority: Keep (P2-no-change). Live sections became `null` + four precise
  caveats while the rendered profile report (6,565 chars, 9 sections,
  0 errors) and coverage (120 cells) returned in the same payload.
  Attributions: `[00:Worked well]`. External-adjacent (our tool) — the
  degrade-to-stored pattern B19/B23 must preserve.
- **W11 — Corpus snippets are schemas; literals and line numbers are stable
  across slices/tracks.**
  Priority: Keep (P2-no-change). Single-site remotes returned exactly one
  verbatim call (`AddIngredientToPizza`, `SlicePizza`, `NewDough`,
  `DraggedToTruck`); the DataStore surface fell out of three literal probes;
  every 03 line citation re-checked in 04 matched exactly; Frost line
  numbers matched ours (D3/D4). Attributions:
  `[04:Worked well (×3 bullets), 03:Context (per-name evidence unit)]`.
  This is why B08's corpus-template mode is viable at all.
- **W12 — Batching + in-script compaction discipline.**
  Priority: Keep (P2-no-change). Parallel `Promise.allSettled` batches of
  6–8 queries with hits sliced to 12–25 and snippets capped ~160 chars
  (~2–4 KB/query vs tens of KB raw); per-name substring with
  `limit`≥expected-hits. Attributions: `[02:Context, 04:Context]`.
  Agent-side practice guard, not a tool feature — refresh runs (index §7)
  should keep it until B11/B12/B13 land.
- **W13 — Frost cross-check primitives: line agreement, env fallback,
  honest decompile-failure accounting.**
  Priority: Keep (P2-no-change, external). `search_scripts` lines matched
  corpus lines exactly (`Animate` 270/334/345; `Paycheck` 256/278/279);
  `get_script_env` listed `LocalMain` functions with debug lines when both
  decompiles failed; `{"decompile_failed":2,…}` accounting instead of a
  silent empty; ~0.1 s decompiles. Attributions:
  `[06:Worked well (×3 bullets), 06:Frost-vs-ours (net verdict bullet:
  Frost = live truth + environment, ours = durable corpus + static graph)]`.
  The honesty shape B10 asks our graph to adopt.

## Proposed-tools index (name + args sketch + gate + owner)

Every `Proposed tools` bullet in the six slices is accounted for below:
17 Proposed-sourced rows for 20 Proposed bullets (merges itemised in the
footer tally), plus 2 clearly labelled Wishlist-sourced addition rows
(`remote_dossier`, `game_info{shape:"plain"}`) that are **not** Proposed
bullets. Slices column uses the same attribution shorthand. Extensions to
existing tools are marked `(extension)`.

| Tool | Args sketch | Gate | Owner | Backlog | Slices |
| --- | --- | --- | --- | --- | --- |
| `loader_freshness` | `{}` (optional `client`) | server-side, always listed | `src/tools.ts` over `src/bridge.ts` | B18 | 00 |
| `harvest_status` | `{placeId}` | server-side | `src/tools.ts` over `src/multi/corpus.ts` + profile store | B14 | 00, 06 |
| `client_correlate` | `{}` | server-side over `src/host/*` (win32-only; typed unsupported elsewhere) | `src/tools.ts` over `src/host/*` | B18 | 00 |
| `service_profile_map` | `{placeId, groupNilParented?}` | server-side, always listed | `src/tools.ts` over `src/analyze/profile.ts`; render `src/analyze/report.ts` | B19 (fix in B06) | 01 |
| `profile_histogram` | `{placeId}` | server-side query; ingest at harvest/dump when client live | `src/tools.ts` + `src/analyze/profile.ts` (new `histogram` kind) | B19 | 01 |
| `executor_status{summaryOnly}` (extension) | `{summaryOnly:true}` | server-side (existing tool) | `src/tools.ts` over `src/bridge.ts`, `src/capabilities.ts` | B15 | 01 |
| `corpus_outline` | `{placeId, path}` | server-side, always listed | `src/tools.ts` over `src/multi/corpus.ts` + `src/analyze/sourceAnalyzer.ts` | B13 | 02 |
| `reference_graph{loadLimit}` (extension) | `{loadLimit?, limit?}` + summary `loadedScripts/corpusScripts/truncated` | server-side | `src/tools.ts` handler + `loadCorpusScripts`; `src/analyze/referenceGraph.ts` | B02, B03 | 02 |
| `remote_catalog` | `{placeId, sources?}` | server-side | `src/tools.ts` over `src/multi/*` stores | B04 | 03 |
| `remote_inventory` (own row; B04 proposes implementing it as `remote_catalog`'s profile-source view) | `{placeId}` | server-side | `src/tools.ts` over profile store | B04 | 06 |
| `reference_graph{action:"dispatch"}` (extension) | `{name?}` (absent = all; incl. `SendData` channels) | server-side | `src/analyze/referenceGraph.ts`, handler `src/tools.ts` | B05 | 03, 04 |
| `remote_template{source}` (extension) | `{remote, source:"corpus"\|"shadow"}`; inbound ⇒ `OnClientEvent` render | server-side | shadow builder `src/multi/*` + `src/analyze/referenceGraph.ts` | B08 | 03 |
| `dead_remotes` fix (behaviour, no new tool) | existing args | existing gate | `src/tools.ts` dead-remote handler | B04 | 03 |
| `scripts_corpus_list` | `{placeId, pathPrefix?}` | server-side, always listed | `src/tools.ts` over `src/multi/*` | B09 | 04, 06 |
| `scripts_corpus_read` (alias `corpus_read`; `scripts_get{path,offset}` is the 03 **Missing** sketch of the same read, not a Proposed bullet) | `{placeId, path, offset?, limit?/maxChars}` | server-side | `src/tools.ts` over `src/multi/*` | B09 | 04, 06 (03 Missing alias) |
| `datastore_surface` | `{placeId}` | server-side static extractor | `src/tools.ts` over `src/multi/*` corpus | B21 | 04 |
| `players_snapshot` field extension (extension) | existing args + Moneyz/attributes/Values fields | existing `TOOL_REQUIREMENTS` (`src/probe/requirements.ts`), unchanged | `src/tools.ts`; loader `roblox/loader.lua` | B21 | 04 |
| `remote_dossier` *(Wishlist-sourced addition — not a Proposed bullet)* | `{name}` | server-side | `src/tools.ts` over `src/multi/*` + `src/analyze/*`; brief `src/analyze/brief.ts` | B20 | 04 (Wishlist) |
| `game_info{shape:"plain"}` (extension) *(Wishlist-sourced addition — not a Proposed bullet)* | existing + `{shape?}` | existing client-job gate (`src/probe/requirements.ts`) | `src/tools.ts`; `roblox/loader.lua` | B26 | 00 (Wishlist) |

**Footer tally (corrected accounting).** Raw `Proposed tools` bullets
total **20** (00:3, 01:3, 02:2, 03:4, 04:4, 06:4 — verified by counting
top-level bullets under each slice's `### Proposed tools` heading). The
table has **19 rows = 17 Proposed-sourced rows + 2 Wishlist-sourced
addition rows** (`remote_dossier` from 04 Wishlist, `game_info{shape:"plain"}`
from 00 Wishlist — labelled in-row, not Proposed bullets). Bullet→row
merges reducing 20 Proposed bullets to 17 Proposed rows (zero dropped):
(1) `harvest_status` — 00 Proposed + 06 Proposed (re-proposed) → 1 row;
(2) `reference_graph{action:"dispatch"}` — 03 Proposed + 04 Proposed → 1 row;
(3) corpus read/list — 04's single Proposed bullet naming **both**
`scripts_corpus_read` and `scripts_corpus_list` (split into its two named
tools) plus 06's two separate Proposed bullets for the same pair → 2 rows
(3 bullets → 2 rows). Non-merges, for the record: 06's `remote_inventory`
keeps its **own row** above (B04 proposes implementing it inside
`remote_catalog` as the profile-source view, but the index preserves the
06 bullet as a distinct row — it is not a row-reducing merge); 03's
`scripts_get{path,offset}` is a **Missing**-subsection sketch (03 Missing),
listed only as an alias on the `scripts_corpus_read` row and counted
nowhere in the 20-bullet Proposed math.

**`proposal-incomplete` marks (truthful per item).** Explicitly marked
`proposal-incomplete` in their item text — because no slice supplies a
complete new-tool name+args+gate+owner proposal (or the surface is
external with no repo owner): **B07** (no new tool proposed for the
ingestion fix; capture fix itself specified), **B16** (projection shapes
specified, no new tool name/gate in any slice), **B24** (external Frost,
no repo-side tool fix), **B25** (external harness shim, no tool proposed),
**B33** (external Frost/swarm tools, no slice-proposed tool), **B35**
(no fix fully specified by any slice; candidate directions only) — 6 items.
Fully-specified behaviour fixes to **existing** tools (existing args/gate
inherited or stated in-item, owners named — therefore correctly carrying
**no** `proposal-incomplete` mark): **B10** (`reference_graph` script-action
echo fields; gate stated in-item), **B12** (`dedupe:"distinct"` option;
gate: server-side), **B17** (scan sharing; gate: n/a behaviour fix),
**B23** (uniform detached gating; gate: `TOOL_REQUIREMENTS` mechanism
stated in-item), **B27** (meta/accounting; gate stated in-item), **B29**
(multi-shape `shapes:[…]`; gate: server-side), **B30** (`caveats:false` /
caveat-ids; gate: server-side), **B31** (coverage flavour labelling; gate
stated in-item), **B34** (harvest guidance/`pathPrefix`; gate: existing
tool's gate) — 9 items. 6 + 9 = 15 items accounted for; no other item
claims or needs the mark.

