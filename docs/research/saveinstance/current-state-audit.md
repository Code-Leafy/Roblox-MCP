# saveinstance_export / saveinstance_retrieve — current-state audit

Cell `roblox-mcp-8bybl8-mxvmubhp0yd` (audit only; no tracked files edited).
Branch `swarm/blade-ball-research` @ `6e89038 chore(release): v1.0.1`.
Goal this is measured against: **Studio-openable binary export without the
executor's `saveinstance()`, broad property/script coverage, streaming for
~156k-descendant places, progress, typed errors/caps.** Recommendations are
directional only (clean-room or permissive-with-attribution, per the
forthcoming survey — no borrowed code proposed here).

## 1. End-to-end flow (as-is)

```
saveinstance_export (MCP tool, src/tools.ts:4420)
  ├─ schema: { options?: unknown, confirm?: bool, timeoutMs?: number, client?: string }  (tools.ts:4422)
  ├─ confirmation tier "destructive" → static confirm:true required
  │     (src/security/confirmation.ts:42,149-152)
  ├─ gate(): REQUIRED.saveinstance_export = ["saveinstance"]  (tools.ts:1013)
  │     any-of (≥1 present) over cached scan, case-insensitive  (tools.ts:450-462)
  │     no scan → not listed/blocked with "load loader + scan" message (tools.ts:451-455)
  │     fail → { ok:false, code:"capability_gate_blocked" }     (tools.ts:1833)
  ├─ jobTool → dispatch(gated) → bridge.submitJob(kind,payload,{clientKey,timeoutMs})
  │     (tools.ts:1849-1850, 1827-1837; bridge.ts:1235-1243,1268-1284)
  │     stripTimeout removes timeoutMs/client from loader payload (tools.ts:1849)
  ├─ loader HANDLERS.saveinstance_export (roblox/loader.lua:7910)
  │     saveFn = resolveName("saveinstance")                    (loader.lua:7912)
  │     ├─ absent/not function → error("missing capability: saveinstance … fallback=<json>") (7918-7919)
  │     │     fallback = buildInventorySummary(): GetDescendants() class histogram,
  │     │     total/counted/capped/byClass, capped at 50,000    (7882-7908; cap loader.lua:7251)
  │     ├─ present → pcall(saveFn, options) | pcall(saveFn)     (7921-7927)
  │     │     options forwarded verbatim as the single arg; no validation/normalisation
  │     └─ pcall fail → error("saveinstance failed: " .. tostringSafe(saveRes)) (7928-7929)
  │     └─ ok → { called:true, result:serializeValue(saveRes,1,{}), resultType,
  │               note:"…loader never writes files" }           (7931-7936)
  └─ tools.ts post-process (4423-4441): re-parse JSON body;
        timeout-text regex /tim(e|ed)\s*out/ → { ok:false, code:"timeout", timeoutMs,
          fallback:{kind:"bounded_inventory", hint:"…options.maxNodes…game_dump/class_histogram"} }
        else echo timeoutMs (+ timeoutHit:false only when ok:true)

saveinstance_retrieve (MCP tool, src/tools.ts:5549) — INDEPENDENT, manual second call
  ├─ schema: { sinceMs?, nameHint?, placeId?, storeAsProfile?, candidateDirs?: unknown, executorName? } (5551)
  ├─ kind "server-side" (src/probe/requirements.ts:421); tier "mutating" (confirmation.ts:64,102)
  ├─ locateSaveinstanceExport (src/host/saveinstanceRetrieve.ts:227):
  │     dirs = candidateDirs arg > ROBLOX_MCP_SAVEINSTANCE_DIRS env > derived
  │     %LOCALAPPDATA%|%APPDATA%|<Executor>/… , ~/Documents/<Executor>/… (195-221,168-193)
  │     walk depth≤4, files≤2000, symlinks skipped, realpath containment (46-47,279,289,314)
  │     match ext ∈ {.rbxm,.rbxmx,.txt,.lua,.json} OR basename∋nameHint (41,297-299)
  │     mtime ≥ sinceMs; newest-first, cap 10                  (307,343-345)
  ├─ none → { ok:false, code:"not_found", found:[], searchedDirs }  (tools.ts:5562-5563)
  └─ newest = found[0] (tools.ts:5565) → retrieveSaveinstanceExport (saveinstanceRetrieve.ts:396):
        cap DEFAULT_RETRIEVE_MAX_BYTES = 5 MiB (42,471-472); sha256 over source bytes (486);
        text = buf.toString("utf8") (485) → vfs.writefile(path, text)  ← see Gap 6
        → exports/[placeId/]<basename> in VirtualFS              (492-498; tools.ts:5570-5583)
```

Bridge plumbing (relevant): `submitJob` is a one-shot promise — job queued to a
polling `/poll` session or waiter, settled once, rejected by a single
`setTimeout(timeoutMs)` (`src/bridge.ts:1268-1311`, timeout error text at
`:1283`; default 30_000 ms at `:558`). There is no progress/cancel-streaming
channel on this path; `job_start` can wrap any registered kind
(`LOADER_JOB_KINDS` includes `saveinstance_export`, `src/tools.ts:619`) and
polls status, but the loader handler itself emits nothing until it returns.

## 2. Gating / probe / capability detail

| Layer | Citation | Shape |
|---|---|---|
| `TOOL_REQUIREMENTS` | `src/probe/requirements.ts:386-389` | `kind:"client-job"`, `capabilities:[["saveinstance"]]` (single-member any-of group), `probes:["probe.saveinstance_typeof"]` |
| Gate table `REQUIRED` | `src/tools.ts:1013` | `saveinstance_export: ["saveinstance"]` (same name, used by `jobTool` at `:1850`) |
| Probe | `src/probe/probes.ts:250-253` | presence tier, `__isFn(__resolve("saveinstance"))` only; "nothing saved/exported" |
| Scan catalog | `roblox/loader.lua:1663-1674` | `saveinstance` in `LEGACY_CATALOG` so the scan reports it even if the executor catalog omits it |
| Retrieve requirement | `requirements.ts:421` | `kind:"server-side"`, no capabilities/probes — always listed, no client needed |
| `capabilities.json` | grep: no `saveinstance` canonical entry; only mention is decompile fallback text (`capabilities.json:745`) | resolver/`explainMissing` have no saveinstance-specific remedy text to draw on |

Any-of semantics (`gate()`, `tools.ts:442-462`): `required` is a list of
alternatives, ≥1 present (case-insensitive, `typeof != "nil"`) passes. With a
one-element list this degenerates to a single hard requirement — there is no
fallback capability (e.g. a clean-room exporter would need its own empty-or-Luau
requirement entry, like `signal_extras: []` does not gate, `tools.ts:1027`).

## 3. Loader handler detail (the only "export" that exists)

- **Args:** `payload.options` passed through as the *sole* argument
  (`loader.lua:7921-7927`). No root instance, class filter, name, format, or
  destination parameter is constructed by us; whatever shape the executor's
  `saveinstance` expects is the caller's problem, and each executor differs.
- **Result shape:** `{called, result: serializeValue(saveRes, 1, {}), resultType, note}`
  (`7931-7936`). Depth-1 entry into the generic serializer (max depth 4,
  strings truncated at 20,000,000 chars — `loader.lua:953-965`), so e.g. a
  returned table of file paths is shallow-copied, and a bare `nil`/boolean
  return (common) yields `resultType` only. **No file bytes, path, size, or
  place id are returned to the host.**
- **Errors are text:** missing-capability and pcall-failure are `error("…")`
  strings (`7918`, `7929`). The fallback histogram rides inside the error text
  as `fallback=<json>` (`7915-7917`) — not a structured field.
- **Fallback inventory:** `GAME:GetDescendants()` counted by class, capped at
  `INVENTORY_SUMMARY_CAP = 50000` (`7251`, loop break `7894`). Counts only —
  no names, paths, properties, scripts, or hierarchy. On a 156k-descendant
  place `capped:true` and `counted=50000` while `total` stays exact
  (`7900-7904`); i.e. the fallback covers ~32% of the place.
- **Never writes files:** asserted by design and pinned by static test
  (`test/loader-fix18-static.test.ts:268-281`: gate string, `pcall(saveFn`,
  no `writefile|appendfile(`, cap `= 50000`, `byClass = counts`).

## 4. Tools-layer detail

`saveinstance_export` (`tools.ts:4420-4441`):
- Schema `options: z.unknown()` (`4422`) — any JSON value reaches the executor
  unchecked; `timeoutMs` is a bare `num` with no clamp (floored, default
  30_000 at `4424`).
- MB-35 timeout handling is **regex-on-error-text** (`4430`): only a `code:"timeout"`
  + `bounded_inventory` hint is synthesised when the bridge timeout string
  matches. The hint suggests `options.maxNodes`/`summaryOnly` — option names
  the *executor's* saveinstance may or may not honour; our loader ignores them.
- Non-timeout failures keep the raw error and echo `timeoutMs` with no
  `timeoutHit` verdict (`4439`; pinned by test below).
- Success body is whatever `dispatch` wraps: `{ok:true, value:{called,result,…}, timeoutMs, timeoutHit:false}`.

`saveinstance_retrieve` (`tools.ts:5549-5585`):
- No correlation with export: caller must re-invoke, typically guessing
  `sinceMs`/`nameHint`; handler always takes `found[0]` (newest) (`5565`) —
  with several executors/places exporting, "newest" may be the wrong file and
  nothing validates place/class content.
- `candidateDirs` filtered to strings silently (`5558`); extensions accepted
  include `.txt/.lua/.json` (`saveinstanceRetrieve.ts:41`) — loose false-positive surface.
- `placeId` string sanitised by regex (`5566`); `storeAsProfile` is
  bool|string tri-state (`5569`, cosmetic: only affects the dest-dir prefix).

## 5. Gap table vs goal

| # | Goal aspect | Current state (citation) | Gap |
|---|---|---|---|
| 1 | Studio-openable binary **without** executor `saveinstance` | Only path is `pcall(executor saveinstance)` (`loader.lua:7924-7926`); absent ⇒ error+histogram (`7913-7919`). Grep of `src/` shows no RBXM/RBXMX writer anywhere — retrieve only copies pre-existing executor files (`saveinstanceRetrieve.ts:396-498`). | **Total.** No clean-room enumerator/serializer exists; executors without `saveinstance` (the majority case the goal targets) get counts only. |
| 2 | Broad property/script coverage | Success returns executor's opaque return value, depth-1 serialised (`loader.lua:7933`, serializer caps `953-965`). Fallback = class counts only (`7899-7907`). No property read (cf. existing `instance_set_properties` decode tags `tools.ts:637`), no script source/`getscriptbytecode` harvesting, no attributes/tags/children structure in any saveinstance path. | **Total** for fallback; **opaque** for executor path. |
| 3 | Streaming ~156k descendants | One atomic bridge job, one `pcall`, one settle (`bridge.ts:1268-1284`); fallback histogram itself caps at 50k (`loader.lua:7251,7894`) and `GetDescendants()` materialises the full table first (`7886`). No chunking, cursor, paging, or resume anywhere in either tool. | **Total.** Single-shot; 156k > 50k cap ⇒ fallback silently partial (flagged `capped`, but unusable as export). |
| 4 | Progress | None. Loader emits logs at best; bridge `JobResult` settles once (`bridge.ts:1271-1284`); `job_start` wrapping (`tools.ts:5028`, kind registered `:619`) adds status polling of the *host* job registry, not in-export progress. | **Total.** A multi-minute export is indistinguishable from a hang until timeout. |
| 5 | Typed errors / caps (export) | Loader errors are free text (`loader.lua:7918,7929`); tools layer infers timeout by regex (`tools.ts:4430`) and synthesises `code:"timeout"` only there; missing-capability surfaces as bridge `error` string (or pre-dispatch `capability_gate_blocked`, `tools.ts:1833`, when scan is fresh). `options` unvalidated (`4422`); `timeoutMs` unbounded (`4424`). | Partial. One typed code (`timeout`); everything else stringly and executor-shape-dependent. |
| 6 | Typed errors / caps (retrieve) + **binary integrity** | Typed codes exist (`invalid_arg/too_large/path_escape/not_found/io`, `saveinstanceRetrieve.ts:49-63`) — good. But: 5 MiB cap (`:42,471-472`) rejects real place dumps; **bytes are decoded as UTF-8 text and re-encoded** (`:485` → `buf.toString("utf8")`; `VFS.writefile` writes `"utf8"`, `src/host/vfs.ts:303-313`), so a binary `.rbxm` is corrupted on copy while `sha256` is computed over the *source* bytes (`:486`) — reported hash/size then describe a file that is not what's stored. VFS default cap 10 MiB (`vfs.ts:91`) is a second ceiling. | **Binary corruption bug-class** for `.rbxm`; caps too small for place-scale files. Text `.rbxmx`/`.lua` survive, binary does not. |
| 7 | Export→retrieve correlation | Two independent manual calls; export returns no path/size/job id (`loader.lua:7931-7936`), retrieve picks newest by mtime (`saveinstanceRetrieve.ts:343-345`, `tools.ts:5565`). No `sinceMs` auto-set from dispatch time. | High: wrong-file and missed-file failures are silent/ambiguous. |
| 8 | Capability breadth in gating | Hard single-capability gate `[["saveinstance"]]` (`requirements.ts:388`, `tools.ts:1013`); probe is typeof-only (`probes.ts:250-253`); no `capabilities.json` canonical entry (only `:745` mention). A clean-room exporter needs no executor capability — but today there is no requirement entry/probe shape for "pure-Luau exporter" under saveinstance's name, and dynamic listing hides the tool pre-scan. | Structural: new exporter must come in as a new tool (or re-pointed requirement) + `LOADER_JOB_KINDS` entry (`tools.ts:619`) + requirement entry, or `job_start` rejects the kind. |
| 9 | Confirmation posture | Export is statically **destructive** (`confirmation.ts:42`) though arguably read-only (it invokes executor code that writes a file somewhere unknown — hence the tier). Retrieve is **mutating** (`:64`, also listed again `:102`). | Acceptable/safe, but a pure-Luau read-only exporter would deserve re-tiering; note `tierForCall` has no saveinstance special-case (`confirmation.ts:122-147`). |

## 6. Existing tests (what is pinned)

- `test/loader-fix18-static.test.ts:268-281` — static pins: `resolveName("saveinstance")`,
  missing-capability error text, `buildInventorySummary()`, `fallback=` in error,
  `pcall(saveFn`, no file-writing calls, `INVENTORY_SUMMARY_CAP = 50000`, `byClass = counts`.
  **Any loader rewrite must update these pins deliberately.**
- `test/livebug-tools-functional.test.ts:739-784` (MB-35) — success echoes
  `timeoutMs`/`timeoutHit:false` and strips `timeoutMs`/`client` from payload;
  timeout-text → `code:"timeout"` + `bounded_inventory` hint mentioning
  `game_dump`/`class_histogram`; missing-saveinstance error preserved, not
  relabelled, `timeoutHit` absent.
- `test/tools-wiring.test.ts:874-895` — dispatch wiring with
  `saveinstance:"function"` present (`:872`, `:887`); `test/tools-wiring.test.ts:1093-1106`
  — retrieve honest not-found (`searchedDirs`) + found→`exports/`.
- `test/saveinstance-retrieve.test.ts` (6 tests) — locate extensions/since/hint/
  sorting/cap-10/containment/env-derived dirs; retrieve round-trip, caps, typed
  errors. **Caveat:** imports `dist/` (`:18-19`, header `:3-4` "Run: npm run build && …"),
  so it tests whatever was last built, not current `src/`. Its round-trip fixture
  is text (`"<roblox version=\"4\">export</roblox>"`, `:175-188`) — binary
  corruption (Gap 6) is untested.
- `test/requirements.test.ts:425` — pins `TOOL_REQUIREMENTS.saveinstance_export.probes = ["probe.saveinstance_typeof"]`.
- Listings pinned in `test/smoke.test.ts:102,106,146`, `test/features.test.ts:165`,
  `test/auto-tools.test.ts:176` (startup lists incl. both tools).

## 7. Baseline results (this audit, branch as-found)

```
$ git status --porcelain --branch   → ## swarm/blade-ball-research...origin/swarm/blade-ball-research
                                      ?? docs/marketing/  ?? docs/research/   (untracked; this file lives here)
$ git log --oneline -1               → 6e89038 chore(release): v1.0.1
$ npx.cmd tsc --noEmit               → TSC_EXIT=0        (npx.ps1 blocked by execution policy; .cmd shim used)
$ node --test test/saveinstance-retrieve.test.ts
                                     → 6 pass / 0 fail  (against existing dist/, see caveat §6)
$ node --test --test-name-pattern="saveinstance|MB-35" \
    test/livebug-tools-functional.test.ts test/tools-wiring.test.ts \
    test/requirements.test.ts test/loader-fix18-static.test.ts test/smoke.test.ts
                                     → 5 pass / 0 fail
       (requirements.test.ts + smoke.test.ts ran as whole files — their
        saveinstance-relevant assertions are file-level listing tests)
```
No full suite run (Blade Ball swarm active, per instructions). No live-client
behaviour verified — tests above are Node-side mocks/statics only, consistent
with `AGENTS.md` ("npm test does not prove behaviour inside a live Roblox client").

## 8. Implications for the clean-room build (directional, no design)

1. New exporter ≠ patching `HANDLERS.saveinstance_export` in place without
   touching pins: `loader-fix18-static` (§6) and `requirements.test.ts:425`
   assert the current executor-delegation shape verbatim.
2. Binary-safe storage is a prerequisite, not a detail: `WriteVfsLike.writefile(path, string)`
   (`saveinstanceRetrieve.ts:353-355`) cannot carry `.rbxm` bytes; a
   `Buffer` write path + raised/streamed caps must land before any binary writer.
3. Streaming needs a protocol decision first: chunked loader jobs with a
   cursor (new `LOADER_JOB_KINDS` entries) or host-side assembly from repeated
   bounded scans (`class_histogram`-style, `loader.lua:2749-2806`, is the
   existing bounded-scan pattern) — the single-shot `submitJob` settle
   (`bridge.ts:1271-1284`) cannot report progress.
4. Typed errors: reuse the retrieve-side code enum pattern
   (`saveinstanceRetrieve.ts:49-63`) on the export side instead of error-text regex (`tools.ts:4430`).
5. Keep `capabilities.json` honest: if a pure-Luau exporter ships, it needs a
   requirement entry with empty/pure-Luau capabilities (pattern: `signal_extras`,
   `tools.ts:1027`) rather than the `[["saveinstance"]]` any-of (`requirements.ts:388`).
