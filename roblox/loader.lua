--[[
  roblox-mcp loader (executor bridge client)

  Copyright (c) 2026 Code-Leafy. MIT License.
  Project: https://github.com/Code-Leafy/Roblox-MCP

  QUICKSTART (compact — this file plus the line below is all you need)
    1. Start the Roblox-MCP server on this PC (MCP client or START.bat).
    2. Execute the one-liner (fetches the bridge-served copy of this file):
         loadstring(game:HttpGet("https://raw.githubusercontent.com/Code-Leafy/Roblox-MCP/main/roblox/bootstrapper.lua"))()
       …or paste this ENTIRE file instead (fails closed without the bridge
       token — the served copy from GET /loader.lua is the correct one).
    3. In your AI chat: executor_status -> executor_capabilities
       (scan first; gated tools stay locked until then).
    Docs: docs/TUTORIAL.md (beginners) · docs/GUIDE.md (setup) ·
          docs/reference.md (all tools) · SECURITY.md (safety).

  HOW TO USE
    1. Start the local bridge server (it listens on 127.0.0.1:8787 by default).
    2. In your executor, paste this ENTIRE file and execute it once.
       (Or loadstring it from wherever you host it, then run the chunk.)
    3. On load it installs a console ring buffer, POSTs its capabilities to
       /capabilities, then long-polls GET /poll and POSTs results to /result.
    4. Dispatch is thread-per-job: the poll loop only parses and enqueues,
       up to MAX_INFLIGHT (4) handlers run at once on their own task.spawn
       threads, the rest wait in a FIFO queue, and each worker POSTs its own
       /result. A long execute/wait_for/teleport job therefore never blocks
       the next poll, the console ring, or another job's result.

  ---------------------------------------------------------------------------
  SECURITY WARNING
  ---------------------------------------------------------------------------
  The bridge URL below is a LOOPBACK HTTP endpoint, but anything that can
  reach it can ask this loader to execute arbitrary Luau code inside your
  Roblox client (job kind "execute"), inspect the game, and drive input.
  That is effectively remote code execution for local processes on this
  machine. Only run the bridge on your own machine, only while you intend
  to use it, and do not expose port 8787 outside loopback. If you set
  BRIDGE_TOKEN, the bridge must require the same token; the loader sends
  it as the "x-roblox-mcp-token" header. Treat the token like a password.
  The bridge embeds its per-session token ONLY in the /loader.lua copy it
  serves (placeholder substitution); the raw file on disk has no token.

  Requires an executor environment (request/http_request, loadstring, ...).
  Plain Luau/Lua without an executor will load what it can and report that
  no HTTP function is available instead of crashing.
]]

local BRIDGE_URL = "http://127.0.0.1:8787"
-- The bridge substitutes __ROBLOX_MCP_BRIDGE_TOKEN__ in the copy it serves
-- from GET /loader.lua only. This raw on-disk file keeps the placeholder:
-- pasting it directly fails closed (no token is sent, the bridge answers
-- 401 with a re-fetch hint). Fetch GET /loader.lua from the bridge and
-- execute the served copy instead.
local BRIDGE_TOKEN = "__ROBLOX_MCP_BRIDGE_TOKEN__"
-- Placeholder built by concatenation ON PURPOSE: the literal placeholder
-- text must never appear in the guard itself, or the bridge's served-copy
-- substitution would rewrite the comparison and nil out a valid token.
local BRIDGE_TOKEN_PLACEHOLDER = "__ROBLOX_MCP_BRIDGE_" .. "TOKEN__"
if BRIDGE_TOKEN == BRIDGE_TOKEN_PLACEHOLDER then
  BRIDGE_TOKEN = nil
end

-- Trim a single trailing slash so BRIDGE_URL .. "/poll" stays well-formed.
local BRIDGE_BASE = BRIDGE_URL
if type(BRIDGE_BASE) == "string" and string.sub(BRIDGE_BASE, -1) == "/" then
  BRIDGE_BASE = string.sub(BRIDGE_BASE, 1, -2)
end

-- Captured before any override, so internal diagnostics never recurse.
local _origPrint = print
local _origWarn = warn

----------------------------------------------------------------------
-- Small safe helpers (pcall everywhere; this chunk must never hard-crash)
----------------------------------------------------------------------

local function safeIndex(t, key)
  if t == nil then return nil end
  local ok, v = pcall(function() return t[key] end)
  if ok then return v end
  return nil
end

local function safeCall(fn, ...)
  if type(fn) ~= "function" then return false, "not a function" end
  return pcall(fn, ...)
end

local function tostringSafe(v)
  local ok, s = pcall(function() return tostring(v) end)
  if ok and type(s) == "string" then return s end
  return "<unprintable>"
end

local function typeofSafe(v)
  local ok, t = pcall(function() return typeof(v) end)
  if ok and type(t) == "string" then return t end
  return type(v)
end

local function isFunctionValue(v)
  return type(v) == "function" or typeofSafe(v) == "function"
end

local function getField(v, key)
  return safeIndex(v, key)
end

local function trimString(s)
  if type(s) ~= "string" then return "" end
  local a = string.gsub(s, "^%s+", "")
  a = string.gsub(a, "%s+$", "")
  return a
end

local function truncateString(s, limit)
  if type(s) ~= "string" then s = tostringSafe(s) end
  local n = tonumber(limit) or 2000
  if n < 0 then n = 0 end
  if #s > n then return string.sub(s, 1, n) end
  return s
end

local function osDateISO()
  local ok, s = pcall(function() return os.date("!%Y-%m-%dT%H:%M:%SZ") end)
  if ok and type(s) == "string" then return s end
  return ""
end

local function osClockMs()
  local ok, s = pcall(function() return os.clock() end)
  if ok and type(s) == "number" then return s * 1000 end
  local ok2, t = pcall(function() return os.time() end)
  if ok2 and type(t) == "number" then return t * 1000 end
  return 0
end

----------------------------------------------------------------------
-- Environment resolution: getgenv() -> shared -> _G
----------------------------------------------------------------------

local function resolveEnvTable()
  local ok, env = pcall(function()
    if type(getgenv) == "function" then return getgenv() end
    return nil
  end)
  if ok and type(env) == "table" then return env end
  local ok2, sh = pcall(function() return shared end)
  if ok2 and type(sh) == "table" then return sh end
  if type(_G) == "table" then return _G end
  return {}
end

local GENv = resolveEnvTable()

local SHARED = nil
do
  local ok, sh = pcall(function() return shared end)
  if ok and type(sh) == "table" then SHARED = sh end
end

local GAME = nil
do
  local ok, g = pcall(function() return game end)
  if ok then GAME = g end
  if GAME == nil then GAME = safeIndex(GENv, "game") or safeIndex(_G, "game") end
end

local TASK = nil
do
  local ok, t = pcall(function() return task end)
  if ok and type(t) == "table" then TASK = t end
end

-- Resolve a global or dotted name ("crypt.encrypt", "Drawing.new",
-- "syn.request") in the executor env first, then _G / shared.
-- VirtualInputManager is a Roblox service, not a global (see catalog
-- detection_probe), so it is resolved via game:GetService when possible.
local function resolveName(name)
  if type(name) ~= "string" or name == "" then return nil end
  if name == "VirtualInputManager" then
    local svc = nil
    if GAME ~= nil then
      local ok, v = pcall(function() return GAME:GetService("VirtualInputManager") end)
      if ok then svc = v end
    end
    if svc ~= nil then return svc end
    local direct = safeIndex(GENv, "VirtualInputManager")
    if direct ~= nil then return direct end
    direct = safeIndex(_G, "VirtualInputManager")
    if direct ~= nil then return direct end
    return nil
  end
  local parts = {}
  for part in string.gmatch(name, "[^%.]+") do
    table.insert(parts, part)
  end
  local cur = nil
  for i = 1, #parts do
    local part = parts[i]
    if i == 1 then
      cur = safeIndex(GENv, part)
      if cur == nil then cur = safeIndex(_G, part) end
      if cur == nil and SHARED ~= nil then cur = safeIndex(SHARED, part) end
      if cur == nil then
        -- Last resort: the ambient global of this chunk.
        cur = safeIndex(_G, part)
      end
    else
      if cur == nil then return nil end
      cur = safeIndex(cur, part)
    end
    if cur == nil then return nil end
  end
  return cur
end

local function isInstanceValue(v)
  return typeofSafe(v) == "Instance"
end

local function instanceName(inst)
  local n = getField(inst, "Name")
  if type(n) == "string" then return n end
  return tostringSafe(inst)
end

local function instanceClass(inst)
  local c = getField(inst, "ClassName")
  if type(c) == "string" then return c end
  return typeofSafe(inst)
end

local function instanceParent(inst)
  local ok, p = pcall(function() return inst.Parent end)
  if ok then return p end
  return nil
end

-- "game.Workspace.Map.Door[2]" style path (index only when needed to
-- disambiguate same-name siblings). resolveInstancePath parses this form.
local function instancePath(inst)
  if not isInstanceValue(inst) then return tostringSafe(inst) end
  local segments = {}
  local cur = inst
  local steps = 0
  while cur ~= nil and steps < 100 do
    steps = steps + 1
    if GAME ~= nil and cur == GAME then
      table.insert(segments, 1, "game")
      break
    end
    local seg = instanceName(cur)
    local parent = instanceParent(cur)
    if isInstanceValue(parent) then
      local ok, kids = pcall(function() return parent:GetChildren() end)
      if ok and type(kids) == "table" then
        local sameName, myIndex, count = {}, 0, 0
        for i = 1, #kids do
          if instanceName(kids[i]) == seg then
            count = count + 1
            table.insert(sameName, kids[i])
            if kids[i] == cur then myIndex = count end
          end
        end
        if count > 1 and myIndex > 0 then
          seg = seg .. "[" .. tostring(myIndex) .. "]"
        end
      end
    else
      seg = seg .. "[nil-parented]"
    end
    table.insert(segments, 1, seg)
    if parent == nil then break end
    cur = parent
  end
  return table.concat(segments, ".")
end

----------------------------------------------------------------------
-- Double-load guard via getgenv()/shared/_G
----------------------------------------------------------------------

local GUARD_KEY = "__ROBLOX_MCP_LOADER_LOADED__"
local SPY_ENV_KEY = "__ROBLOX_MCP_REMOTE_SPY__"
local STATE_ENV_KEY = "__ROBLOX_MCP_LOADER_STATE__"
-- Self-update one-shot flag: lives in getgenv (and _G) so a successful
-- /loader.lua takeover (which creates a brand-new STATE) still knows this
-- session already attempted an update and never retries.
local SELFUPDATE_FLAG_KEY = "__ROBLOX_MCP_SELFUPDATE_ATTEMPTED__"

local function existingGuard()
  local v = safeIndex(GENv, GUARD_KEY)
  if v ~= nil then return v end
  if SHARED ~= nil then
    v = safeIndex(SHARED, GUARD_KEY)
    if v ~= nil then return v end
  end
  return safeIndex(_G, GUARD_KEY)
end

local existing = existingGuard()

-- Reload takeover. Replaces the old "already loaded; ignoring duplicate load"
-- early return: reloads left zombie instances behind (their pollLoop and
-- postLogEntry threads kept running). Now an existing STATE is deactivated
-- (active=false, pollRunning=false) so its pollLoop exits at the top of its
-- next iteration and its appendConsole/postLogEntry early-return, and this
-- chunk installs fresh state on top.
--
-- Restore design: we have no handle to run or uninstall the old chunk's
-- closures, so we (a) deactivate the old STATE (stale wrappers then skip
-- buffering/posting and just forward once to the original), (b) adopt the
-- old STATE's originalPrint/originalWarn as our _origPrint/_origWarn so the
-- new wrappers wrap the TRUE originals and never chain onto the old wrapper,
-- and (c) reset the print/warn globals to the originals only when the current
-- global still equals the wrapper ref the old STATE recorded at install
-- (printOverride/warnOverride). If the ref is missing we assume any
-- non-original print/warn global is a stale loader wrapper and reset it
-- anyway (best-effort pcall); the new installConsoleOverrides then wraps the
-- originals. If something is uncertain we still proceed.
local PREV_STATE = nil
if type(existing) == "table" then
  PREV_STATE = existing
  pcall(function() existing.active = false end)
  pcall(function() existing.pollRunning = false end)
  -- Also stop the old dispatcher from starting queued work: its workers that
  -- are already running cannot be preempted (Luau), so they may still POST a
  -- late /result for their current job. That is acceptable - the bridge either
  -- resolves the original promise or answers 404 for an expired id.
  pcall(function() existing.draining = true end)
  -- Round2: previous instance's status pill must not outlive the takeover.
  pcall(function()
    local prevPill = safeIndex(existing, "statusPillGui")
    if prevPill ~= nil then
      pcall(function() prevPill:Destroy() end)
      existing.statusPillGui = nil
    end
  end)

  local prevOrigPrint = safeIndex(PREV_STATE, "originalPrint")
  local prevOrigWarn = safeIndex(PREV_STATE, "originalWarn")
  if isFunctionValue(prevOrigPrint) then _origPrint = prevOrigPrint end
  if isFunctionValue(prevOrigWarn) then
    _origWarn = prevOrigWarn
  elseif isFunctionValue(prevOrigPrint) then
    _origWarn = prevOrigPrint -- warn missing in this env: fall back to print
  end

  local oldPrintWrapper = safeIndex(PREV_STATE, "printOverride")
  local oldWarnWrapper = safeIndex(PREV_STATE, "warnOverride")
  local function unwrapGlobal(tbl, key, wrapperRef, origFn)
    if type(tbl) ~= "table" or not isFunctionValue(origFn) then return end
    local cur = safeIndex(tbl, key)
    if cur == nil or cur == origFn then return end
    local known = isFunctionValue(wrapperRef) and cur == wrapperRef
    local assumed = not isFunctionValue(wrapperRef)
    if known or assumed then
      pcall(function() tbl[key] = origFn end)
    end
  end
  unwrapGlobal(GENv, "print", oldPrintWrapper, _origPrint)
  unwrapGlobal(GENv, "warn", oldWarnWrapper, _origWarn)
  unwrapGlobal(_G, "print", oldPrintWrapper, _origPrint)
  unwrapGlobal(_G, "warn", oldWarnWrapper, _origWarn)
  if SHARED ~= nil then
    unwrapGlobal(SHARED, "print", oldPrintWrapper, _origPrint)
    unwrapGlobal(SHARED, "warn", oldWarnWrapper, _origWarn)
  end
  pcall(_origPrint, "[roblox-mcp] loader reloaded; previous instance deactivated")
end

----------------------------------------------------------------------
-- Shared loader state
----------------------------------------------------------------------

local STATE = {
  active = true,
  version = "1.0.0",
  originalPrint = _origPrint,
  originalWarn = _origWarn,
  console = {},
  consoleSeq = 0,
  consoleInstalled = false,
  postingLog = false,
  pollRunning = false,
  polyfillsLoaded = false,
  httpMissingLogged = false,
  -- Round2 protocol versioning: set when the bridge's poll response header
  -- X-Roblox-Mcp-Protocol does not match PROTOCOL_VERSION (warn once).
  protocolStale = false,
  protocolWarned = false,
  protocolServerVersion = nil,
  -- Loader-version announce (per session, never persisted): the single
  -- loaderVersionAnnounced flag dedupes the bridge-header and GitHub checks;
  -- loaderVersionBridgeVerdict records the first bridge compare ("newer" |
  -- "older" | "equal") so a bridge-newer announce suppresses the GitHub one.
  loaderVersionAnnounced = false,
  loaderVersionBridgeVerdict = nil,
  -- One-shot self-update guard: set true BEFORE fetching /loader.lua on a
  -- bridge-newer mismatch, so a failed fetch never retries this session.
  -- Seeded from the getgenv flag so a takeover reload keeps the guard.
  protocolUpdateAttempted = safeIndex(GENv, SELFUPDATE_FLAG_KEY) == true
    or safeIndex(_G, SELFUPDATE_FLAG_KEY) == true,
  -- Round2 status pill ScreenGui (status_pill job); destroyed on hide,
  -- shutdown, and reload takeover of the previous instance.
  statusPillGui = nil,
  -- Fix18 gated-resource state: live Drawing objects (drawing_* jobs) and open
  -- executor WebSockets (ws_* jobs). Both maps are id -> record and capped in
  -- the handlers; removed/closed ids free their slots.
  drawings = {},
  drawingSeq = 0,
  websockets = {},
  wsSeq = 0,
  -- Thread-per-job dispatch state (see "Thread-per-job dispatch" below).
  -- queue is a FIFO with a head index: enqueue at head+count, dequeue by
  -- advancing head (no table.remove(1) O(n) churn).
  sessionKey = nil,
  queue = { items = {}, head = 1, count = 0 },
  inflight = 0,
  queued = 0,
  discardedJobs = 0,
  pumping = false,
  draining = false,
  drainWatchdog = false,
  jobThreads = {},
  remoteSpy = {
    active = false,
    hooked = false,
    mode = nil,
    original = nil,
    events = {},
  },
  -- Hook-free shadow listeners (shadow_start / shadow_stop / shadow_events /
  -- bindable_listen, see the "Shadow jobs" section below). Additive taps only.
  shadowActive = false,
  shadowConnections = {},
  shadowBuffer = {},
  shadowSeq = 0,
  shadowDropped = 0,
  bindableActive = false,
  bindableConnections = {},
  -- Function-handle store (function identity): handles minted by
  -- connections_of / search_gc / upvalues / function_protos resolve back to
  -- the closure inside later jobs (upvalues, function_info, script_decompile)
  -- on THIS client only; the map is bounded by LC.FUNCTION_HANDLE_CAP.
  functionHandles = {},
  functionHandleSeq = 0,
  -- AI script sessions (script_session_start/stop/list): id -> record.
  scriptSessions = {},
  scriptSessionSeq = 0,
  -- Hooks this loader installed (hook_inventory): id -> {id,kind,active}.
  hookRegistry = {},
  hookSeq = 0,
}

-- If the previous instance was in the middle of remote spying, its installed
-- hook keeps pushing calls into the previous remoteSpy table; adopt that
-- table so remote_events / remote_spy_stop keep working after a reload.
if PREV_STATE ~= nil then
  local prevSpy = safeIndex(PREV_STATE, "remoteSpy")
  if type(prevSpy) == "table" then STATE.remoteSpy = prevSpy end

  -- Shadow listeners of the previous instance: disconnect the old taps now
  -- (the old callbacks also self-disconnect through the STATE.active guard on
  -- their next event), and adopt the buffered history + seq counter so
  -- shadow_events keeps paging from where the previous loader left off.
  local shadowMaps = { "shadowConnections", "bindableConnections" }
  for i = 1, #shadowMaps do
    local map = safeIndex(PREV_STATE, shadowMaps[i])
    if type(map) == "table" then
      for key, conn in pairs(map) do
        if conn ~= nil then
          pcall(function() conn:Disconnect() end)
        end
        map[key] = nil
      end
    end
  end
  local prevShadowBuffer = safeIndex(PREV_STATE, "shadowBuffer")
  if type(prevShadowBuffer) == "table" then STATE.shadowBuffer = prevShadowBuffer end
  STATE.shadowSeq = tonumber(safeIndex(PREV_STATE, "shadowSeq")) or 0
  -- The adopted cursor must never fall behind the adopted history: if the
  -- previous shadowSeq was stale/reset while entries remained (or an old
  -- in-flight callback appended after the snapshot), recompute it from the
  -- buffer max so new events get strictly higher seqs (paging never skips or
  -- replays entries after a reload takeover).
  if type(prevShadowBuffer) == "table" then
    for i = 1, #prevShadowBuffer do
      local e = prevShadowBuffer[i]
      local eSeq = type(e) == "table" and tonumber(e.seq) or nil
      if eSeq ~= nil and eSeq > STATE.shadowSeq then STATE.shadowSeq = eSeq end
    end
  end
  STATE.shadowDropped = tonumber(safeIndex(PREV_STATE, "shadowDropped")) or 0
end

local function setEnvKey(tblEnv, key, value)
  if type(tblEnv) ~= "table" then return end
  pcall(function() tblEnv[key] = value end)
end

setEnvKey(GENv, GUARD_KEY, STATE)
if SHARED ~= nil then setEnvKey(SHARED, GUARD_KEY, STATE) end
setEnvKey(_G, GUARD_KEY, STATE)
setEnvKey(GENv, STATE_ENV_KEY, STATE)
setEnvKey(GENv, SPY_ENV_KEY, STATE.remoteSpy)

local function setGlobalValue(name, value)
  local anyOk = false
  local ok1 = pcall(function() GENv[name] = value end)
  if ok1 then anyOk = true end
  local ok2 = pcall(function() _G[name] = value end)
  if ok2 then anyOk = true end
  if SHARED ~= nil then
    local ok3 = pcall(function() SHARED[name] = value end)
    if ok3 then anyOk = true end
  end
  return anyOk
end

local function spawnThread(fn)
  if TASK ~= nil and isFunctionValue(safeIndex(TASK, "spawn")) then
    local ok = pcall(function() TASK.spawn(fn) end)
    if ok then return true end
  end
  local sp = safeIndex(GENv, "spawn") or safeIndex(_G, "spawn")
  if isFunctionValue(sp) then
    local ok = pcall(sp, fn)
    if ok then return true end
  end
  -- No scheduler available: run inline (last resort, Roblox always has task).
  local ok = pcall(fn)
  return ok
end

local function waitSeconds(sec)
  sec = tonumber(sec) or 0
  if sec <= 0 then return end
  if TASK ~= nil and isFunctionValue(safeIndex(TASK, "wait")) then
    local ok = pcall(function() TASK.wait(sec) end)
    if ok then return end
  end
  local w = safeIndex(GENv, "wait") or safeIndex(_G, "wait")
  if isFunctionValue(w) then
    pcall(w, sec)
  end
end

----------------------------------------------------------------------
-- Thread-per-job dispatch: FIFO queue + concurrency semaphore.
--   * The poll loop only parses, enqueues and re-polls; it never runs a
--     handler, so a long execute/wait_for/teleport job cannot block the
--     next poll, the console ring, or another job's /result POST.
--   * Every job runs in its own task.spawn thread (spawnThread above).
--   * MAX_INFLIGHT = 4 handlers run at once. The bridge pins 8 in-flight
--     per client, so 4 leaves headroom for the dispatcher + result POSTs
--     and matches typical executor thread budgets.
--   * Overflow waits in a FIFO queue - never dropped, never reordered: a
--     dropped job strands the bridge promise until its 30s timeout, which
--     is the worst failure mode. The loader queue is therefore unbounded;
--     the bridge job timeout is the only backpressure.
--   * Luau is cooperative. A handler that never yields (a long pure-Luau
--     execute body) cannot be preempted by shutdown or by another job;
--     only yielding handlers (task.wait, request, ...) interleave.
--   * Print attribution: Luau has no thread-local print hook, so the console
--     ring tags each entry with the job id of the running coroutine (see
--     currentThreadRef). Prints from child threads a handler spawned are
--     untagged and get claimed by the first job that finishes after them -
--     best effort, documented (spec 5).
----------------------------------------------------------------------

local MAX_INFLIGHT = 4
local DRAIN_GRACE_SECONDS = 5
local PER_JOB_LOG_CAP = 200

STATE.maxInflight = MAX_INFLIGHT

-- Forward declarations: the queue primitives are used by HANDLERS.shutdown
-- (defined below), while the worker body needs HANDLERS (defined below that).
local runJobThread
local pumpQueue

-- Running coroutine, used to tag print output with the job that produced it.
local function currentThreadRef()
  -- Ambient Luau global first (always present in a Roblox script env), then
  -- the resolved env table, so a sandboxed getgenv cannot hide it.
  local ok0, th0 = pcall(function() return coroutine.running() end)
  if ok0 and th0 ~= nil then return th0 end
  local co = resolveName("coroutine")
  if type(co) ~= "table" then return nil end
  local running = safeIndex(co, "running")
  if not isFunctionValue(running) then return nil end
  local ok, th = pcall(running)
  if ok and th ~= nil then return th end
  return nil
end

local function jobIdForCurrentThread()
  local map = STATE.jobThreads
  if type(map) ~= "table" then return nil end
  local th = currentThreadRef()
  if th == nil then return nil end
  return map[th]
end

local function queueDepth()
  local q = STATE.queue
  if type(q) ~= "table" then return 0 end
  local n = tonumber(q.count) or 0
  if n < 0 then n = 0 end
  return n
end

-- Poll-loop side: turn a bridge job into a ticket and hand it to the queue.
-- Nothing here runs a handler.
local function enqueueJob(job)
  local q = STATE.queue
  local kind = tostringSafe(job.kind)
  local payload = job.payload
  if type(payload) ~= "table" then
    -- Tolerate bridges that flatten payload fields onto the job object.
    payload = {}
    for k, v in pairs(job) do
      if k ~= "id" and k ~= "kind" then payload[k] = v end
    end
  end
  local ticket = {
    id = job.id,
    kind = kind,
    payload = payload,
    -- startSeq is re-stamped when the job is handed to a worker thread:
    -- time spent waiting in the FIFO must not pull other jobs' output in.
    startSeq = STATE.consoleSeq,
    -- client_key captured at receipt time: the job must answer as the client
    -- that received it (registry keys can gain a suffix after reconnects).
    -- Read from STATE (set right after CLIENT_KEY is computed) because this
    -- function is defined before the local CLIENT_KEY comes into scope.
    clientKey = STATE.clientKey or "unknown",
    -- Session this worker belongs to, so a reload takeover can never be
    -- confused about which loader instance a late result came from.
    session = STATE.sessionKey,
    receivedAt = osClockMs(),
    posted = false,
  }
  q.items[q.head + q.count] = ticket
  q.count = q.count + 1
  STATE.queued = q.count
  pumpQueue()
  return ticket
end

local function dequeueJob()
  local q = STATE.queue
  if (tonumber(q.count) or 0) <= 0 then
    q.items = {}
    q.head = 1
    q.count = 0
    STATE.queued = 0
    return nil
  end
  local ticket = q.items[q.head]
  if ticket == nil then
    -- Defensive: a hole means the counters drifted; reset rather than spin.
    q.items = {}
    q.head = 1
    q.count = 0
    STATE.queued = 0
    return nil
  end
  q.items[q.head] = nil
  q.head = q.head + 1
  q.count = q.count - 1
  if q.count <= 0 then
    -- Fully drained: reset so the array cannot grow without bound.
    q.items = {}
    q.head = 1
    q.count = 0
  end
  STATE.queued = q.count
  return ticket
end

-- Drop jobs that never started. They are NOT answered: posting an error for a
-- job whose handler never ran would poison handler telemetry, and the bridge's
-- pending-job timeout (30s default) already rejects them cleanly. (Spec 6.)
local function discardQueuedJobs(reason)
  local q = STATE.queue
  local n = queueDepth()
  q.items = {}
  q.head = 1
  q.count = 0
  STATE.queued = 0
  STATE.discardedJobs = (STATE.discardedJobs or 0) + n
  if n > 0 then
    pcall(_origPrint, "[roblox-mcp] dropped " .. tostring(n)
      .. " queued job(s) without a result (" .. tostringSafe(reason) .. ")")
  end
  return n
end

-- Semaphore + FIFO pump. Fills free slots from the queue head, so a finishing
-- worker always releases its slot to the oldest waiting job (FIFO-fair).
pumpQueue = function()
  if STATE.pumping then return end
  if STATE.draining or STATE.active == false then return end
  STATE.pumping = true
  local okPump, pumpErr = pcall(function()
    while STATE.draining == false and STATE.active ~= false do
      if STATE.inflight >= MAX_INFLIGHT then break end
      local ticket = dequeueJob()
      if ticket == nil then break end
      STATE.inflight = STATE.inflight + 1
      ticket.startSeq = STATE.consoleSeq
      spawnThread(function()
        runJobThread(ticket)
      end)
    end
  end)
  STATE.pumping = false
  if not okPump then
    pcall(_origPrint, "[roblox-mcp] queue pump failed: " .. tostringSafe(pumpErr))
  end
end

-- Shutdown drain: let running workers finish and POST, bounded by a grace
-- window, then abandon. Abandoning cannot kill the thread (Luau), it only
-- stops waiting - a late result is answered 404 by the bridge and ignored.
local function startDrainWatchdog()
  if STATE.drainWatchdog then return end
  STATE.drainWatchdog = true
  spawnThread(function()
    local waited = 0
    while waited < DRAIN_GRACE_SECONDS and STATE.inflight > 0 do
      waitSeconds(0.1)
      waited = waited + 0.1
    end
    STATE.drainWatchdog = false
    if STATE.inflight > 0 then
      pcall(_origPrint, "[roblox-mcp] shutdown drain grace (" .. tostring(DRAIN_GRACE_SECONDS)
        .. "s) expired with " .. tostring(STATE.inflight)
        .. " worker(s) still running; Luau cannot preempt a running thread, so those jobs "
        .. "may still POST a late /result after the bridge has timed them out")
    end
  end)
end

-- Per-job console slice: this job's tagged entries plus untagged entries since
-- its dispatch seq (claimed once, so a concurrent job's result never repeats
-- them), capped at PER_JOB_LOG_CAP entries (the ring itself is capped at 500).
local function collectJobLogs(jobId, startSeq)
  local out = {}
  local buf = STATE.console
  local from = tonumber(startSeq) or 0
  for i = 1, #buf do
    local e = buf[i]
    if type(e) == "table" and (e.seq or 0) > from then
      if e.jobId == jobId then
        table.insert(out, e)
      elseif e.jobId == nil then
        e.jobId = jobId
        table.insert(out, e)
      end
    end
  end
  if #out > PER_JOB_LOG_CAP then
    local trimmed = {}
    local first = #out - PER_JOB_LOG_CAP + 1
    for i = first, #out do
      table.insert(trimmed, out[i])
    end
    return trimmed
  end
  return out
end

----------------------------------------------------------------------
-- JSON: HttpService when available, small pure-Lua fallback otherwise
----------------------------------------------------------------------

local function getHttpService()
  if GAME == nil then return nil end
  local ok, svc = pcall(function() return GAME:GetService("HttpService") end)
  if ok and svc ~= nil then return svc end
  return nil
end

local function jsonEncodeFallback(v, seen)
  seen = seen or {}
  local tv = type(v)
  if v == nil then
    return "null"
  elseif tv == "boolean" then
    return v and "true" or "false"
  elseif tv == "number" then
    if v ~= v or v == math.huge or v == -math.huge then return "null" end
    return tostring(v)
  elseif tv == "string" then
    local out = { '"' }
    for i = 1, #v do
      local c = string.sub(v, i, i)
      local b = string.byte(c)
      if c == '"' then table.insert(out, '\\"')
      elseif c == "\\" then table.insert(out, "\\\\")
      elseif c == "\n" then table.insert(out, "\\n")
      elseif c == "\r" then table.insert(out, "\\r")
      elseif c == "\t" then table.insert(out, "\\t")
      elseif b ~= nil and b < 32 then table.insert(out, string.format("\\u%04x", b))
      else table.insert(out, c) end
    end
    table.insert(out, '"')
    return table.concat(out)
  elseif tv == "table" then
    if seen[v] then return '"__cycle__"' end
    seen[v] = true
    -- Array check: keys are exactly integers 1..n.
    local count, maxKey, isArray = 0, 0, true
    for k, _ in pairs(v) do
      count = count + 1
      if type(k) ~= "number" or k < 1 or math.floor(k) ~= k then
        isArray = false
        break
      end
      if k > maxKey then maxKey = k end
    end
    local parts = {}
    if isArray and count == maxKey then
      for i = 1, count do
        table.insert(parts, jsonEncodeFallback(v[i], seen))
      end
      seen[v] = nil
      return "[" .. table.concat(parts, ",") .. "]"
    end
    for k, val in pairs(v) do
      if val ~= nil then
        local ks = jsonEncodeFallback(tostringSafe(k), seen)
        table.insert(parts, ks .. ":" .. jsonEncodeFallback(val, seen))
      end
    end
    seen[v] = nil
    return "{" .. table.concat(parts, ",") .. "}"
  else
    return jsonEncodeFallback(tostringSafe(v), seen)
  end
end

local function jsonEncode(value)
  local svc = getHttpService()
  if svc ~= nil and isFunctionValue(safeIndex(svc, "JSONEncode")) then
    local ok, s = pcall(function() return svc:JSONEncode(value) end)
    if ok and type(s) == "string" then return s end
  end
  local ok, s = pcall(jsonEncodeFallback, value, nil)
  if ok and type(s) == "string" then return s end
  error("JSON encode failed: " .. tostringSafe(s), 0)
end

local function jsonDecode(str)
  local svc = getHttpService()
  if svc ~= nil and isFunctionValue(safeIndex(svc, "JSONDecode")) then
    local ok, v = pcall(function() return svc:JSONDecode(str) end)
    if ok then return v end
  end
  -- Minimal fallback parser (only used when HttpService is unavailable).
  if type(str) ~= "string" then error("JSON decode expects a string", 0) end
  local pos, len = 1, #str
  local parseValue
  local function skipWs()
    while pos <= len do
      local c = string.sub(str, pos, pos)
      if c == " " or c == "\t" or c == "\n" or c == "\r" then pos = pos + 1 else break end
    end
  end
  local function parseString()
    pos = pos + 1 -- opening quote
    local out = {}
    while pos <= len do
      local c = string.sub(str, pos, pos)
      if c == '"' then
        pos = pos + 1
        return table.concat(out)
      elseif c == "\\" then
        local n = string.sub(str, pos + 1, pos + 1)
        if n == "n" then table.insert(out, "\n"); pos = pos + 2
        elseif n == "r" then table.insert(out, "\r"); pos = pos + 2
        elseif n == "t" then table.insert(out, "\t"); pos = pos + 2
        elseif n == "b" then table.insert(out, "\b"); pos = pos + 2
        elseif n == "f" then table.insert(out, "\f"); pos = pos + 2
        elseif n == "u" then
          local hex = string.sub(str, pos + 2, pos + 5)
          local code = tonumber(hex, 16) or 63
          if code < 128 then
            table.insert(out, string.char(code))
          elseif code < 2048 then
            table.insert(out, string.char(192 + math.floor(code / 64), 128 + (code % 64)))
          else
            table.insert(out, string.char(224 + math.floor(code / 4096),
              128 + (math.floor(code / 64) % 64), 128 + (code % 64)))
          end
          pos = pos + 6
        else
          table.insert(out, n); pos = pos + 2
        end
      else
        table.insert(out, c); pos = pos + 1
      end
    end
    error("unterminated JSON string", 0)
  end
  parseValue = function()
    skipWs()
    local c = string.sub(str, pos, pos)
    if c == "{" then
      pos = pos + 1
      local obj = {}
      skipWs()
      if string.sub(str, pos, pos) == "}" then pos = pos + 1; return obj end
      while true do
        skipWs()
        local key = parseString()
        skipWs()
        if string.sub(str, pos, pos) ~= ":" then error("expected ':' in JSON object", 0) end
        pos = pos + 1
        obj[key] = parseValue()
        skipWs()
        local sep = string.sub(str, pos, pos)
        if sep == "}" then pos = pos + 1; return obj
        elseif sep == "," then pos = pos + 1
        else error("expected ',' or '}' in JSON object", 0) end
      end
    elseif c == "[" then
      pos = pos + 1
      local arr = {}
      skipWs()
      if string.sub(str, pos, pos) == "]" then pos = pos + 1; return arr end
      while true do
        table.insert(arr, parseValue())
        skipWs()
        local sep = string.sub(str, pos, pos)
        if sep == "]" then pos = pos + 1; return arr
        elseif sep == "," then pos = pos + 1
        else error("expected ',' or ']' in JSON array", 0) end
      end
    elseif c == '"' then
      return parseString()
    elseif string.sub(str, pos, pos + 3) == "true" then
      pos = pos + 4; return true
    elseif string.sub(str, pos, pos + 4) == "false" then
      pos = pos + 5; return false
    elseif string.sub(str, pos, pos + 3) == "null" then
      pos = pos + 4; return nil
    else
      local rest = string.sub(str, pos)
      local numStr = string.match(rest, "^%-?%d+%.?%d*[eE]?[%+%-]?%d*")
      local num = tonumber(numStr)
      if num == nil then error("invalid JSON value at byte " .. tostring(pos), 0) end
      pos = pos + #numStr
      return num
    end
  end
  local value = parseValue()
  return value
end

----------------------------------------------------------------------
-- Serializer: depth 4, strings cut at SERIALIZE_STRING_LIMIT
-- (20000000 chars), cycle-safe, Roblox types tagged so they survive JSON.
----------------------------------------------------------------------

local SERIALIZE_MAX_DEPTH = 4
local SERIALIZE_STRING_LIMIT = 20000000

local serializeValue
serializeValue = function(v, depth, seen)
  depth = depth or 0
  seen = seen or {}
  if v == nil then return nil end
  local tv = type(v)
  if tv == "boolean" or tv == "number" then
    return v
  elseif tv == "string" then
    return truncateString(v, SERIALIZE_STRING_LIMIT)
  end

  local typeName = typeofSafe(v)

  if typeName == "Instance" then
    return {
      __instance = instanceName(v),
      class = instanceClass(v),
      path = instancePath(v),
    }
  elseif typeName == "Vector3" then
    return { __type = "Vector3", x = getField(v, "X"), y = getField(v, "Y"), z = getField(v, "Z") }
  elseif typeName == "Vector2" then
    return { __type = "Vector2", x = getField(v, "X"), y = getField(v, "Y") }
  elseif typeName == "CFrame" then
    local out = { __type = "CFrame" }
    local ok, comps = pcall(function() return v:GetComponents() end)
    if ok and type(comps) == "table" then
      out.components = comps
      out.x, out.y, out.z = comps[1], comps[2], comps[3]
    else
      local pos = getField(v, "Position")
      if pos ~= nil then
        out.x, out.y, out.z = getField(pos, "X"), getField(pos, "Y"), getField(pos, "Z")
      end
    end
    return out
  elseif typeName == "Color3" then
    return { __type = "Color3", r = getField(v, "R"), g = getField(v, "G"), b = getField(v, "B") }
  elseif typeName == "UDim2" then
    local xUDim, yUDim = getField(v, "X"), getField(v, "Y")
    return {
      __type = "UDim2",
      xScale = xUDim ~= nil and getField(xUDim, "Scale") or nil,
      xOffset = xUDim ~= nil and getField(xUDim, "Offset") or nil,
      yScale = yUDim ~= nil and getField(yUDim, "Scale") or nil,
      yOffset = yUDim ~= nil and getField(yUDim, "Offset") or nil,
    }
  elseif typeName == "UDim" then
    return { __type = "UDim", scale = getField(v, "Scale"), offset = getField(v, "Offset") }
  elseif typeName == "Rect" then
    local mn, mx = getField(v, "Min"), getField(v, "Max")
    return {
      __type = "Rect",
      minX = mn ~= nil and getField(mn, "X") or nil, minY = mn ~= nil and getField(mn, "Y") or nil,
      maxX = mx ~= nil and getField(mx, "X") or nil, maxY = mx ~= nil and getField(mx, "Y") or nil,
    }
  elseif typeName == "EnumItem" then
    return { __type = "EnumItem", name = getField(v, "Name"), value = tostringSafe(v) }
  elseif typeName == "BrickColor" then
    local col = getField(v, "Color")
    return {
      __type = "BrickColor",
      number = getField(v, "Number"),
      color = col ~= nil and serializeValue(col, depth + 1, seen) or nil,
    }
  elseif tv ~= "table" then
    -- function / thread / other userdata
    return { __type = typeName, value = truncateString(tostringSafe(v), SERIALIZE_STRING_LIMIT) }
  end

  -- Plain table.
  if depth > SERIALIZE_MAX_DEPTH then
    return { __type = "table", truncated = true, reason = "max depth " .. tostring(SERIALIZE_MAX_DEPTH) }
  end
  if seen[v] then
    return { __type = "table", cycle = true }
  end
  seen[v] = true
  local out = {}
  for k, val in pairs(v) do
    local key
    if type(k) == "string" then
      key = k
    elseif type(k) == "number" and math.floor(k) == k then
      key = k
    else
      key = tostringSafe(k)
    end
    local sv = serializeValue(val, depth + 1, seen)
    if sv ~= nil then out[key] = sv end
  end
  seen[v] = nil
  return out
end

----------------------------------------------------------------------
-- Bounded snapshot caches. Short TTL, keyed, LRU-capped,
-- with an explicit refresh bypass. A cached entry is a plain table the
-- caller owns; the cache only stamps createdAt/lastUsed/ageMs/snapshotId.
----------------------------------------------------------------------

local function newSnapshotCache(cap)
  local n = math.floor(tonumber(cap) or 1)
  if n < 1 then n = 1 end
  return { entries = {}, seq = 0, cap = n }
end

local function snapshotCacheCount(cache)
  local n = 0
  for _ in pairs(cache.entries) do n = n + 1 end
  return n
end

-- Fresh (within ttlMs) entry for key, or nil. Expired entries are dropped.
local function snapshotCacheGet(cache, key, ttlMs, now)
  if cache == nil or key == nil then return nil end
  local entry = cache.entries[key]
  if entry == nil then return nil end
  local age = now - (tonumber(entry.createdAt) or 0)
  if age < 0 or age > ttlMs then
    cache.entries[key] = nil
    return nil
  end
  entry.lastUsed = now
  entry.ageMs = age
  return entry
end

-- Insert/replace entry, evicting the least-recently-used snapshot when the
-- hard cap is reached. Returns the stored entry (snapshotId assigned).
local function snapshotCachePut(cache, key, value, now)
  if cache == nil or key == nil then return nil end
  local entries = cache.entries
  if entries[key] == nil and snapshotCacheCount(cache) >= cache.cap then
    local evictKey, evictAt = nil, nil
    for k, e in pairs(entries) do
      local at = tonumber(e.lastUsed or e.createdAt) or 0
      if evictAt == nil or at < evictAt then evictKey, evictAt = k, at end
    end
    if evictKey ~= nil then entries[evictKey] = nil end
  end
  cache.seq = (tonumber(cache.seq) or 0) + 1
  local entry = value or {}
  entry.createdAt = now
  entry.lastUsed = now
  entry.ageMs = 0
  entry.snapshotId = "snap-" .. tostring(cache.seq)
  entries[key] = entry
  return entry
end

-- Stable cache-key signature: ordered parts joined with \1; table values are
-- serialized (jsonEncode over serializeValue) with a tostring fallback.
local function snapshotSig(parts)
  local out = {}
  for i = 1, #parts do
    local v = parts[i]
    if type(v) == "table" then
      local ok, enc = pcall(function() return jsonEncode(serializeValue(v, 3, {})) end)
      if ok and type(enc) == "string" then
        out[i] = enc
      else
        out[i] = tostringSafe(v)
      end
    else
      out[i] = tostringSafe(v)
    end
  end
  return table.concat(out, "\1")
end

----------------------------------------------------------------------
-- Deterministic ordering + offset paging for list-style jobs (wish 4):
-- remote_list / network_list / script_list page a FILTERED list sorted by
-- path, then name, then class, so page N+1 continues exactly where page N
-- stopped (no overlap, no gap) for a stable game.
----------------------------------------------------------------------

local function entrySortPath(e)
  if type(e.remotePath) == "string" then return e.remotePath end
  if type(e.path) == "string" then return e.path end
  return ""
end

local function sortedByPathThenName(items)
  table.sort(items, function(a, b)
    local pa, pb = entrySortPath(a), entrySortPath(b)
    if pa ~= pb then return pa < pb end
    local na, nb = tostringSafe(a.name), tostringSafe(b.name)
    if na ~= nb then return na < nb end
    return tostringSafe(a.class) < tostringSafe(b.class)
  end)
  return items
end

-- `offset` (or its string alias `cursor`) is a non-negative integer index
-- into the filtered, deterministically ordered list. Invalid values are a
-- typed error, never silently treated as 0.
local function pagingOffset(payload)
  local raw = payload.offset
  if raw == nil then raw = payload.cursor end
  if raw == nil then return 0 end
  local n = tonumber(raw)
  if n == nil or n ~= n or n < 0 then
    error("invalid_argument: offset/cursor must be a non-negative integer (got " .. tostringSafe(raw) .. ")", 0)
  end
  return math.floor(n)
end

-- Additive paging envelope shared by the list jobs. nextOffset/cursor are
-- absent (JSON null) on the final page; `truncated` stays owned by callers.
local function attachPaging(out, offset, pageSize, total)
  out.offset = offset
  out.pageSize = pageSize
  out.hasMore = (offset + pageSize) < total
  if out.hasMore then
    out.nextOffset = offset + pageSize
    out.cursor = tostring(offset + pageSize)
  end
  out.pagingNote = "deterministic order (path, then name); offset/cursor page the filtered list; nextOffset/cursor is null at the end; hasMore is the paging truth (truncated keeps its legacy page<total meaning)"
  return out
end

----------------------------------------------------------------------
-- Client identity. CLIENT_KEY is computed once at load (identifyexecutor()
-- name, or "unknown") and sent on every bridge call so the bridge can tell
-- loader instances apart: poll GET query, /capabilities query + body, /log body.
----------------------------------------------------------------------

-- Loader release version: bumped with package.json on every release that
-- changes this file; the bridge parses it from the anchor, never a copy in src/.
local LOADER_VERSION = "1.0.3" -- ROBLOX_MCP_LOADER_VERSION

-- Round2 wire protocol version. Sent as the X-Roblox-Mcp-Protocol header on
-- every httpRequest (poll/log/caps/result). If the bridge replies on poll
-- with a different value the loader warns once and flags STATE.protocolStale.
local PROTOCOL_VERSION = "14"

-- Parse a protocol version header to an integer prefix for the self-update
-- gate: "3" -> 3, "2.1" -> 2, "2" -> 2, garbage -> nil. Only a strictly
-- GREATER bridge version triggers an update fetch (older bridge = downgrade
-- refused, warn only; equal = no mismatch path).
local function parseProtocolInt(v)
  if type(v) == "number" then
    if v ~= v then return nil end
    return math.floor(v)
  end
  if type(v) ~= "string" then return nil end
  local digits = string.match(trimString(v), "^%d+")
  if digits == nil then return nil end
  return tonumber(digits)
end

-- Compare two loader-release versions (3-part numeric core): -1/0/1, or nil
-- when either side is malformed (callers stay silent). Suffixes are
-- validated but ignored for ordering; components cap at 6 digits.
local function compareLoaderVersions(a, b)
  local function parseParts(v)
    if type(v) ~= "string" then return nil end
    local s = trimString(v)
    if s == "" then return nil end
    if string.sub(s, 1, 1) == "v" then s = string.sub(s, 2) end
    local plusPos = string.find(s, "+", 1, true)
    if plusPos ~= nil then
      local build = string.sub(s, plusPos + 1)
      if string.match(build, "^[A-Za-z0-9%.%-]+$") == nil then return nil end
      s = string.sub(s, 1, plusPos - 1)
    end
    local dashPos = string.find(s, "-", 1, true)
    if dashPos ~= nil then
      local pre = string.sub(s, dashPos + 1)
      if string.match(pre, "^[A-Za-z0-9%.%-]+$") == nil then return nil end
      s = string.sub(s, 1, dashPos - 1)
    end
    local maj, min, pat = string.match(s, "^(%d+)%.(%d+)%.(%d+)$")
    if maj == nil then return nil end
    if #maj > 6 or #min > 6 or #pat > 6 then return nil end
    return tonumber(maj), tonumber(min), tonumber(pat)
  end
  local aMaj, aMin, aPat = parseParts(a)
  if aMaj == nil then return nil end
  local bMaj, bMin, bPat = parseParts(b)
  if bMaj == nil then return nil end
  if aMaj ~= bMaj then return aMaj < bMaj and -1 or 1 end
  if aMin ~= bMin then return aMin < bMin and -1 or 1 end
  if aPat ~= bPat then return aPat < bPat and -1 or 1 end
  return 0
end

local CLIENT_KEY = "unknown"
do
  local idFn = resolveName("identifyexecutor")
  if isFunctionValue(idFn) then
    local ok, nm = pcall(idFn)
    if ok and type(nm) == "string" and trimString(nm) ~= "" then
      CLIENT_KEY = nm
    end
  end
end

-- Suffix: "<executorName>#<4 digits>" computed ONCE per loader load, so two
-- loader instances on the same executor (or a reconnect on the same PC) get
-- distinct client keys. math.random is seeded from os.time + os.clock plus a
-- sub-millisecond clock fraction and a pre-seed random mix, so two loads in
-- the same wall-clock millisecond (paste twice / reload takeover) still
-- diverge. The '#' is percent-encoded on the wire by urlEncode (%23) and
-- decoded back to '#' by the bridge's URLSearchParams (query) / JSON body;
-- the bridge's sanitizeClientKey maps '#' -> '_' ("Solara#1234" ->
-- "Solara_1234") and its session split on '#' still shows the executor name.
do
  local seedOk, seed = pcall(function()
    return os.time() + math.floor(os.clock() * 1000)
  end)
  if not seedOk or type(seed) ~= "number" then
    local okT, t = pcall(function() return os.time() end)
    seed = (okT and type(t) == "number") and t or 0
  end
  -- Extra entropy, each read pcall-guarded (some executors omit os.clock or
  -- clamp math.randomseed): sub-ms clock fraction + whatever RNG state the
  -- executor already has.
  local okFine, fine = pcall(function()
    local c = os.clock()
    return (c - math.floor(c)) * 1000000
  end)
  if okFine and type(fine) == "number" and fine == fine then
    seed = seed + math.floor(fine)
  end
  local okMix, mix = pcall(function() return math.random(0, 999999) end)
  if okMix and type(mix) == "number" and mix == mix then
    seed = seed + math.floor(mix)
  end
  pcall(function() math.randomseed(seed) end)
  -- Burn a few draws first: a clamped/ignored seed only shows on draw #1 in
  -- some executors; the 4-digit draw below then comes from the mixed state.
  for _i = 1, 3 do pcall(function() math.random() end) end
  local okRand, n = pcall(function() return math.random(1000, 9999) end)
  local suffix = "0000"
  if okRand and type(n) == "number" then
    suffix = string.format("%04d", math.floor(n) % 10000)
  end
  CLIENT_KEY = CLIENT_KEY .. "#" .. suffix
end

local function urlEncode(s)
  if type(s) ~= "string" then s = tostringSafe(s) end
  local svc = getHttpService()
  if svc ~= nil then
    local ok, enc = pcall(function() return svc:UrlEncode(s) end)
    if ok and type(enc) == "string" then return enc end
  end
  -- Fallback: percent-encode every byte outside [A-Za-z0-9-_.]
  local ok2, enc2 = pcall(function()
    return (string.gsub(s, "[^A-Za-z0-9%-_%.]", function(c)
      return string.format("%%%02X", string.byte(c))
    end))
  end)
  if ok2 and type(enc2) == "string" then return enc2 end
  return s
end

local CLIENT_KEY_ENC = urlEncode(CLIENT_KEY)
local POLL_URL = BRIDGE_BASE .. "/poll?client_key=" .. CLIENT_KEY_ENC

-- Per-instance session id. Diagnostics only: it is NOT sent to the bridge
-- (the bridge keys sessions by client_key), it exists so a worker thread can
-- prove which loader instance it belongs to and so a reload takeover can tell
-- a late result from an old worker apart from a new one.
STATE.clientKey = CLIENT_KEY
STATE.loaderVersion = LOADER_VERSION
STATE.sessionKey = CLIENT_KEY .. "@" .. osDateISO()

----------------------------------------------------------------------
-- HTTP resolver + normalized requests
-- Runtime type-check, in order: request, http_request, syn.request,
-- syn.http_request. Response normalized to {Status, Body}.
----------------------------------------------------------------------

local HTTP_CANDIDATES = { "request", "http_request", "syn.request", "syn.http_request" }

-- Transport resolution NEVER uses the polyfill pack's bridge-backed
-- request impl (installed as global `request` when no native exists):
-- loader poll/result/log/capabilities traffic routed through /proxy/http
-- would hit the bridge's private-host rejection and the client would die
-- post-bootstrap. Polyfill-installed candidates are identified by the
-- pack's GENv tracking table plus its identity marker
-- GENv.__ROBLOX_MCP_BRIDGE_REQUEST__ (the exact installed function).
-- HANDLERS.http_request may fall back to that impl LAST (epic2 section):
-- an explicit tool call asking for executor request semantics is honest
-- there, and proxy errors pass through as typed failures.
local function resolveHttpFn()
  local identityMarker = safeIndex(GENv, "__ROBLOX_MCP_BRIDGE_REQUEST__")
  local tracking = safeIndex(GENv, "__ROBLOX_MCP_POLYFILLS__")
  for i = 1, #HTTP_CANDIDATES do
    local name = HTTP_CANDIDATES[i]
    local fn = resolveName(name)
    if isFunctionValue(fn) then
      local polyfillImpl = identityMarker ~= nil and fn == identityMarker
      if not polyfillImpl and (name == "request" or name == "syn.request")
        and type(tracking) == "table" and tracking[name] == true then
        polyfillImpl = true
      end
      if not polyfillImpl then
        return fn, name
      end
    end
  end
  return nil, nil
end

local function httpRequest(method, url, body, extraHeaders)
  local fn, usedName = resolveHttpFn()
  if fn == nil then
    error("no HTTP function available; tried: " .. table.concat(HTTP_CANDIDATES, ", "), 0)
  end
  local headers = {}
  if type(extraHeaders) == "table" then
    for k, val in pairs(extraHeaders) do headers[k] = val end
  end
  if type(BRIDGE_TOKEN) == "string" and BRIDGE_TOKEN ~= "" then
    headers["x-roblox-mcp-token"] = BRIDGE_TOKEN
  end
  -- Round2: protocol version on every request. This makes headers non-empty
  -- even without a token, which is fine: the empty-Headers omission below
  -- only triggers when the table is truly empty.
  headers["X-Roblox-Mcp-Protocol"] = PROTOCOL_VERSION
  local opts = { Url = url, Method = method }
  -- Omit Headers entirely when empty: some executors (Solara) JSON-encode
  -- the options table and an empty Luau table encodes as [] not {}, which
  -- makes request() fail ("Can't parse JSON") before any network traffic.
  if next(headers) ~= nil then opts.Headers = headers end
  if body ~= nil then opts.Body = body end
  local ok, resp = pcall(fn, opts)
  if not ok then
    error("HTTP " .. tostringSafe(usedName) .. " failed for " .. tostringSafe(method)
      .. " " .. tostringSafe(url) .. ": " .. tostringSafe(resp), 0)
  end
  if type(resp) == "string" then
    return { Status = 200, Body = resp, Success = true, Headers = {} }
  end
  if type(resp) ~= "table" then
    return { Status = 0, Body = tostringSafe(resp), Success = false, Headers = {} }
  end
  -- Response headers (various casings across executors) so pollLoop can read
  -- the bridge's X-Roblox-Mcp-Protocol version. Normalized to a plain table.
  local respHeaders = {}
  local rawHeaders = resp.Headers or resp.headers
  if type(rawHeaders) == "table" then
    for hk, hv in pairs(rawHeaders) do respHeaders[hk] = hv end
  end
  local status = resp.Status
  if status == nil then status = resp.StatusCode end
  if status == nil then status = resp.statusCode end
  if status == nil then status = resp.status end
  if status == nil then status = 0 end
  local respBody = resp.Body
  if respBody == nil then respBody = resp.body end
  if respBody == nil then respBody = "" end
  if type(respBody) ~= "string" then respBody = tostringSafe(respBody) end
  return { Status = status, Body = respBody, Success = resp.Success, Headers = respHeaders }
end

-- Case-insensitive response-header read. Executors return header tables in
-- arbitrary casings ("X-Roblox-Mcp-Protocol", "x-roblox-mcp-protocol",
-- "X-ROBLOX-MCP-PROTOCOL") and some wrap values in a 1-element array, so the
-- poll loop must not hard-code two exact key spellings. Returns a trimmed
-- non-empty string or nil.
local function headerGet(headers, name)
  if type(headers) ~= "table" or type(name) ~= "string" then return nil end
  local wanted = string.lower(name)
  local found = nil
  for hk, hv in pairs(headers) do
    if type(hk) == "string" and string.lower(hk) == wanted then
      found = hv
      break
    end
  end
  if type(found) == "table" then found = found[1] end
  if type(found) ~= "string" then return nil end
  found = trimString(found)
  if found == "" then return nil end
  return found
end

local function httpPostJson(path, payload)
  local body = jsonEncode(payload)
  return httpRequest("POST", BRIDGE_BASE .. path, body, { ["Content-Type"] = "application/json" })
end

----------------------------------------------------------------------
-- Console ring buffer (capacity 500). Overrides print/warn at load,
-- restore-safe, and POSTs each entry to /log best-effort.
----------------------------------------------------------------------

local CONSOLE_CAP = 500

local function consoleSince(sinceSeq)
  local out = {}
  local buf = STATE.console
  for i = 1, #buf do
    local e = buf[i]
    if type(e) == "table" and (sinceSeq == nil or (e.seq or 0) > sinceSeq) then
      table.insert(out, e)
    end
  end
  return out
end

local postLogEntry -- forward declaration (used by appendConsole)

local function appendConsole(level, ...)
  -- Deactivated (shut down or superseded by a newer loader instance): do not
  -- buffer or POST. The calling print/warn wrapper still forwards to the
  -- original, so the game's output prints exactly once.
  if STATE.active == false then return nil end
  local argc = select("#", ...)
  local parts = {}
  for i = 1, argc do
    local arg = select(i, ...)
    if type(arg) == "string" then
      table.insert(parts, arg)
    else
      table.insert(parts, tostringSafe(arg))
    end
  end
  STATE.consoleSeq = STATE.consoleSeq + 1
  local entry = {
    seq = STATE.consoleSeq,
    level = level,
    message = truncateString(table.concat(parts, " "), SERIALIZE_STRING_LIMIT),
    time = osDateISO(),
    -- Which job's worker thread printed this (nil for prints we cannot
    -- attribute: the loader itself, executor callbacks, child threads).
    jobId = jobIdForCurrentThread(),
  }
  table.insert(STATE.console, entry)
  while #STATE.console > CONSOLE_CAP do
    table.remove(STATE.console, 1)
  end
  if postLogEntry ~= nil then
    pcall(postLogEntry, entry)
  end
  return entry
end

postLogEntry = function(entry)
  if STATE.active == false then return end
  if STATE.postingLog then return end
  local fn = resolveHttpFn()
  if fn == nil then return end -- buffer keeps it; posting is best-effort only
  spawnThread(function()
    if STATE.active == false then return end
    if STATE.postingLog then return end
    STATE.postingLog = true
    pcall(httpPostJson, "/log", {
      level = entry.level,
      message = entry.message,
      seq = entry.seq,
      time = entry.time,
      client_key = CLIENT_KEY,
    })
    STATE.postingLog = false
  end)
end

local function restoreConsole()
  if _origPrint ~= nil then setGlobalValue("print", _origPrint) end
  if _origWarn ~= nil then setGlobalValue("warn", _origWarn) else setGlobalValue("warn", _origPrint) end
  STATE.consoleInstalled = false
end
STATE.restoreConsole = restoreConsole

-- Restore print/warn to the true originals, but only where the current global
-- is still the wrapper THIS state installed (never clobber someone else's).
local function restoreConsoleIfOurs()
  local printWrapper = STATE.printOverride
  local warnWrapper = STATE.warnOverride
  local warnOrig = _origWarn
  if not isFunctionValue(warnOrig) then warnOrig = _origPrint end
  local function unwrap(tbl, key, wrapper, origFn)
    if type(tbl) ~= "table" or not isFunctionValue(wrapper) or not isFunctionValue(origFn) then return end
    local cur = safeIndex(tbl, key)
    if cur == wrapper then
      pcall(function() tbl[key] = origFn end)
    end
  end
  unwrap(GENv, "print", printWrapper, _origPrint)
  unwrap(GENv, "warn", warnWrapper, warnOrig)
  unwrap(_G, "print", printWrapper, _origPrint)
  unwrap(_G, "warn", warnWrapper, warnOrig)
  if SHARED ~= nil then
    unwrap(SHARED, "print", printWrapper, _origPrint)
    unwrap(SHARED, "warn", warnWrapper, warnOrig)
  end
  if STATE.consoleInstalled then STATE.consoleInstalled = false end
end
STATE.restoreConsoleIfOurs = restoreConsoleIfOurs

local function installConsoleOverrides()
  if STATE.consoleInstalled then return end
  local newPrint = function(...)
    appendConsole("info", ...)
    if _origPrint ~= nil then pcall(_origPrint, ...) end
  end
  local newWarn = function(...)
    appendConsole("warn", ...)
    if _origWarn ~= nil then
      pcall(_origWarn, ...)
    elseif _origPrint ~= nil then
      pcall(_origPrint, ...)
    end
  end
  local okPrint = setGlobalValue("print", newPrint)
  local okWarn = setGlobalValue("warn", newWarn)
  -- Even if the host env is read-only, the buffer still works via appendConsole.
  STATE.consoleInstalled = okPrint or okWarn
  STATE.printOverride = newPrint
  STATE.warnOverride = newWarn
end

-- Loader-version announce (advisory only, once per session): the shared
-- announced flag is set BEFORE printing so bridge and GitHub checks can
-- never double-fire. Prints via the captured original print plus the
-- ring-buffer console channel; never the overridden print (recursion).
local function announceLoaderVersion(msg)
  if STATE.loaderVersionAnnounced then return end
  STATE.loaderVersionAnnounced = true
  pcall(_origPrint, msg)
  pcall(function() appendConsole("warn", msg) end)
end

-- Load-time GitHub check: fetch the raw loader from GitHub main token-free
-- (the loopback token must never leave the machine), parse its anchor, and
-- announce once when upstream is newer. Every failure is silent. Not gated
-- on poll/token success, so a stale raw-pasted loader still hears about it.
local function checkGithubLoaderVersion()
  if STATE.loaderVersionAnnounced then return end
  if STATE.loaderVersionBridgeVerdict == "newer" then return end
  local url = "https://raw.githubusercontent.com/Code-Leafy/Roblox-MCP/main/roblox/loader.lua"
  local body = nil
  if GAME ~= nil then
    local ok, res = pcall(function() return GAME:HttpGet(url) end)
    if ok and type(res) == "string" then body = res end
  end
  if body == nil then
    local fn = resolveHttpFn()
    if fn ~= nil then
      local ok, r = pcall(fn, { Url = url, Method = "GET", Headers = { Accept = "text/plain" } })
      if ok and type(r) == "table" then
        local b = r.Body or r.body
        if type(b) == "string" then body = b end
      end
    end
  end
  if body == nil or trimString(body) == "" then return end
  local gh = string.match(body, 'local LOADER_VERSION%s*=%s*"([^"]+)"%s*%-%-%s*ROBLOX_MCP_LOADER_VERSION')
  if gh == nil then return end
  local cmp = compareLoaderVersions(gh, LOADER_VERSION)
  if cmp == nil or cmp <= 0 then return end
  if STATE.loaderVersionAnnounced then return end
  if STATE.loaderVersionBridgeVerdict == "newer" then return end
  announceLoaderVersion("[roblox-mcp] New loader version " .. gh
    .. " available on GitHub (you: " .. LOADER_VERSION
    .. "). Update: git pull, npm run build, restart the server (START.bat), then re-paste the bootstrapper one-liner."
    .. " Releases: https://github.com/Code-Leafy/Roblox-MCP/releases")
end

----------------------------------------------------------------------
-- Capability scanner.
-- CATALOG lists all 121 unc-proof item names, in fixture order --
-- no invented names. It replaces the old
-- 74-name executor-api catalog so scan parity is 121/121 on every scan.
-- Plain globals (96) are resolved as a global in the getgenv env (then
-- _G/shared) and reported with typeof; the 25 dotted namespace members
-- (crypt.hash, syn.request, Drawing.new, debug.getproto, cache.invalidate,
-- WebSocket.connect, Drawing.Fonts, ...) are probed as parent table typeof
-- == "table" first, then the member lookup in pcall. Present keys are the
-- canonical/dotted names exactly as in unc-proof.json.
----------------------------------------------------------------------

local CATALOG = {
  "getgc",
  "getreg",
  "filtergc",
  "getgenv",
  "getrenv",
  "getscripthash",
  "getscripts",
  "getsenv",
  "getrunningscripts",
  "getloadedmodules",
  "getscriptbytecode",
  "getscriptfromthread",
  "getcallingscript",
  "getscriptclosure",
  "getnamecallmethod",
  "isreadonly",
  "getrawmetatable",
  "setrawmetatable",
  "setreadonly",
  "debug.getproto",
  "debug.getconstants",
  "debug.getprotos",
  "debug.setstack",
  "debug.getconstant",
  "debug.getupvalue",
  "debug.getupvalues",
  "debug.setupvalue",
  "debug.setconstant",
  "debug.getstack",
  "gethiddenproperty",
  "sethiddenproperty",
  "setthreadidentity",
  "getthreadidentity",
  "isscriptable",
  "setscriptable",
  "replicatesignal",
  "getconnections",
  "firesignal",
  "cleardrawcache",
  "isrenderobj",
  "getrenderproperty",
  "setrenderproperty",
  "Drawing.new",
  "getcustomasset",
  "makefolder",
  "isfile",
  "delfile",
  "loadfile",
  "writefile",
  "isfolder",
  "listfiles",
  "delfolder",
  "readfile",
  "appendfile",
  "identifyexecutor",
  "request",
  "cloneref",
  "fireclickdetector",
  "fireproximityprompt",
  "gethui",
  "compareinstances",
  "getcallbackvalue",
  "getnilinstances",
  "getinstances",
  "firetouchinterest",
  "base64encode",
  "lz4compress",
  "base64decode",
  "lz4decompress",
  "newcclosure",
  "clonefunction",
  "restorefunction",
  "isexecutorclosure",
  "islclosure",
  "iscclosure",
  "loadstring",
  "getfunctionhash",
  "checkcaller",
  "hookmetamethod",
  "hookfunction",
  "WebSocket.connect",
  "cache.invalidate",
  "cache.iscached",
  "cache.replace",
  "rconsoleclear",
  "rconsolecreate",
  "rconsoledestroy",
  "rconsoleinput",
  "rconsoleprint",
  "rconsolesettitle",
  "crypt.base64encode",
  "crypt.base64decode",
  "crypt.encrypt",
  "crypt.decrypt",
  "crypt.generatebytes",
  "crypt.generatekey",
  "crypt.hash",
  "debug.getinfo",
  "dofile",
  "isrbxactive",
  "mouse1click",
  "mouse1press",
  "mouse1release",
  "mouse2click",
  "mouse2press",
  "mouse2release",
  "mousemoveabs",
  "mousemoverel",
  "mousescroll",
  "setrbxclipboard",
  "messagebox",
  "queue_on_teleport",
  "setclipboard",
  "setfpscap",
  "Drawing",
  "Drawing.Fonts",
  "WebSocket",
  "decompile",
  "getrunnablescripts",
  "fireresource",
  "syn.request",
}

-- Legacy extras (NOT part of the 121 unc-proof parity set). Probed the same
-- way and reported alongside the parity names, never counted in
-- raw.scanCount:
--  * old-catalog names still used by host gates / aliases: VirtualInputManager
--    + keypress/keyrelease/keyclick (click/key_press/type_text), getexecutorname,
--    http_request, crypt.hmac, crypt.random, clearqueueonteleport;
--  * fix18-research presence-matrix names referenced by tool requirements:
--    WebSocket.new (legacy WS factory), saveinstance, getfps, getping,
--    getmemoryusage, gcinfo, getfpscap, getclipboard, getthreadidentity,
--    getthreadcontext, ThreadContext;
--  * screenshot capture names gated by the screenshot tool / probe
--    (screenshot_capture order): takescreenshot, takesscreenshot, screenshot.
local LEGACY_CATALOG = {
  "getexecutorname",
  "http_request",
  "crypt.hmac",
  "crypt.random",
  "VirtualInputManager",
  "keypress",
  "keyrelease",
  "keyclick",
  "clearqueueonteleport",
  "WebSocket.new",
  "saveinstance",
  "getfps",
  "getping",
  "getmemoryusage",
  "gcinfo",
  "getfpscap",
  "getclipboard",
  "getthreadidentity",
  "getthreadcontext",
  "ThreadContext",
  -- round2 actors/teleport-queue gate names (requirements-referenced)
  "getactors",
  "getteleportqueue",
  "clearteleportqueue",
  -- screenshot capture gate names (probe.screenshot_capture candidates)
  "screenshot",
  "takescreenshot",
  "takesscreenshot",
}

-- Dotted member probe ("crypt.hash", "syn.request", "Drawing.new", ...):
-- parent must exist with typeof == "table", then the member is read inside
-- pcall (so __index metatables such as syn's are honoured). Returns
-- (value, "present") or (nil, "parent_missing" | "missing").
local function probeDottedMember(name)
  local dotPos = string.find(name, ".", 1, true)
  if dotPos == nil then return nil, "missing" end
  local head = string.sub(name, 1, dotPos - 1)
  local member = string.sub(name, dotPos + 1)
  local parent = resolveName(head)
  if parent == nil then return nil, "parent_missing" end
  if typeofSafe(parent) ~= "table" then return nil, "parent_missing" end
  local okMember, mem = pcall(function() return parent[member] end)
  if okMember and mem ~= nil then return mem, "present" end
  return nil, "missing"
end

local function scanCapabilities()
  local present = {}
  local missing = {}
  local parentMissing = {}
  local namespaceSet = {}
  local allNames = {}
  for i = 1, #CATALOG do allNames[#allNames + 1] = CATALOG[i] end
  for i = 1, #LEGACY_CATALOG do allNames[#allNames + 1] = LEGACY_CATALOG[i] end
  for i = 1, #allNames do
    local name = allNames[i]
    local v = nil
    if string.find(name, ".", 1, true) ~= nil then
      local dottedValue, dottedStatus = probeDottedMember(name)
      v = dottedValue
      if dottedStatus == "parent_missing" then
        table.insert(parentMissing, name)
      end
    else
      v = resolveName(name)
    end
    if v ~= nil then
      present[name] = typeofSafe(v)
    else
      table.insert(missing, name)
    end
    local dotPos = string.find(name, ".", 1, true)
    if dotPos ~= nil then
      local head = string.sub(name, 1, dotPos - 1)
      if resolveName(head) ~= nil or present[name] ~= nil then
        namespaceSet[head] = true
      end
    end
  end
  local namespaces = {}
  for k in pairs(namespaceSet) do table.insert(namespaces, k) end
  table.sort(namespaces)
  local raw = {
    namespaces = namespaces,
    scanCount = #CATALOG,
    legacyCount = #LEGACY_CATALOG,
    totalProbed = #allNames,
  }
  if #parentMissing > 0 then raw.parentMissing = parentMissing end
  for k in pairs(namespaceSet) do raw[k] = true end

  local executor = "unknown"
  local executorVersion = nil
  local idFn = resolveName("identifyexecutor")
  if isFunctionValue(idFn) then
    local ok, nm, ver = pcall(idFn)
    if ok and type(nm) == "string" and nm ~= "" then
      executor = nm
      if type(ver) == "string" then executorVersion = ver end
    end
  end
  if executorVersion ~= nil then raw.executorVersion = executorVersion end

  return {
    executor = executor,
    scannedAt = osDateISO(),
    present = present,
    missing = missing,
    raw = raw,
  }
end

local function scanAndPost()
  local report = scanCapabilities()
  report.client_key = CLIENT_KEY
  -- Round2 additive protocol fields (back-compat: older bridges ignore them).
  if type(report.raw) == "table" then
    report.raw.protocolVersion = PROTOCOL_VERSION
    report.raw.protocolStale = STATE.protocolStale == true
  end
  local ok, err = pcall(httpPostJson, "/capabilities?client_key=" .. CLIENT_KEY_ENC, report)
  if not ok then
    pcall(_origPrint, "[roblox-mcp] POST /capabilities failed: " .. tostringSafe(err))
  end
  return report
end

----------------------------------------------------------------------
-- Instance helpers for jobs
----------------------------------------------------------------------

local function readonlyChildren(inst)
  local ok, kids = pcall(function() return inst:GetChildren() end)
  if ok and type(kids) == "table" then return kids end
  return {}
end

local function splitPathSegments(pathStr)
  -- Split on "." while respecting [...] segments (which may contain dots
  -- inside quotes, e.g. Map["A.B"]).
  local segments = {}
  local cur = {}
  local inBracket, inQuote = false, false
  local i = 1
  while i <= #pathStr do
    local c = string.sub(pathStr, i, i)
    if inQuote then
      table.insert(cur, c)
      if c == '"' then inQuote = false end
    elseif c == '"' and inBracket then
      inQuote = true
      table.insert(cur, c)
    elseif c == "[" then
      inBracket = true
      table.insert(cur, c)
    elseif c == "]" then
      inBracket = false
      table.insert(cur, c)
    elseif c == "." and not inBracket then
      table.insert(segments, table.concat(cur))
      cur = {}
    else
      table.insert(cur, c)
    end
    i = i + 1
  end
  table.insert(segments, table.concat(cur))
  local out = {}
  for j = 1, #segments do
    local s = trimString(segments[j])
    if s ~= "" then table.insert(out, s) end
  end
  return out
end

local function resolveInstancePath(pathStr)
  if GAME == nil then
    error("missing capability: game (DataModel global not available)", 0)
  end
  if isInstanceValue(pathStr) then return pathStr end
  if pathStr == nil then return GAME end
  if type(pathStr) ~= "string" then
    error("instance path must be a string, got: " .. typeofSafe(pathStr), 0)
  end
  local trimmed = trimString(pathStr)
  if trimmed == "" then return GAME end
  -- Accept every path spelling the suite emits: "game.X.Y" (canonical),
  -- "game://X/Y" (remote_inventory) and "game:/X/Y". Normalizing here fixes
  -- all resolveInstancePath users at once (remote_fire, script_list, ...).
  if string.sub(trimmed, 1, 7) == "game://" then
    trimmed = "game." .. string.gsub(string.sub(trimmed, 8), "/+", ".")
  elseif string.sub(trimmed, 1, 6) == "game:/" then
    trimmed = "game." .. string.gsub(string.sub(trimmed, 7), "/+", ".")
  elseif string.sub(trimmed, 1, 5) == "game:" then
    trimmed = "game." .. string.gsub(string.sub(trimmed, 6), "^/+", "")
  end
  trimmed = trimString(trimmed)
  if trimmed == "" or trimmed == "game." then return GAME end
  local segments = splitPathSegments(trimmed)
  local cur = GAME
  local startIdx = 1
  if segments[1] == "game" then startIdx = 2 end
  for i = startIdx, #segments do
    local seg = segments[i]
    local segName, segIndex = seg, nil
    local quoted = string.match(seg, "^(.+)%[%s*\"([^\"]*)\"%s*%]$")
    local numeric = string.match(seg, "^(.+)%[(%d+)%]$")
    if quoted ~= nil then
      local nm = string.match(seg, "^.+%[%s*\"([^\"]*)\"%s*%]$")
      segName = nm or seg
    elseif numeric ~= nil then
      local nm, idx = string.match(seg, "^(.+)%[(%d+)%]$")
      segName = nm
      segIndex = tonumber(idx)
    end
    local matched = nil
    if cur == GAME then
      -- Top-level DataModel child: a service may not appear in
      -- game:GetChildren() even though it exists. Resolve by GetService first
      -- (game.Workspace, game.ReplicatedStorage, game.Players, ...), then fall
      -- back to the plain child walk for non-service top-level instances.
      local getSvc = safeIndex(GAME, "GetService")
      if isFunctionValue(getSvc) then
        local okSvc, svc = pcall(getSvc, GAME, segName)
        if okSvc and isInstanceValue(svc) then matched = svc end
      end
    end
    if matched == nil then
      local kids = readonlyChildren(cur)
      local candidates = {}
      for j = 1, #kids do
        if instanceName(kids[j]) == segName then
          table.insert(candidates, kids[j])
        end
      end
      if #candidates == 0 then
        error("instance path not found: " .. trimmed .. " (segment '" .. segName .. "')", 0)
      end
      if segIndex ~= nil then
        matched = candidates[segIndex]
        if matched == nil then
          error("instance path not found: " .. trimmed .. " (segment '" .. seg .. "' out of range)", 0)
        end
      else
        matched = candidates[1]
      end
    elseif segIndex ~= nil then
      -- GetService already produced the concrete service; an explicit [n] on it
      -- is only valid for n == 1 (there is exactly one).
      if segIndex ~= 1 then
        error("instance path not found: " .. trimmed .. " (segment '" .. seg .. "' out of range)", 0)
      end
    end
    cur = matched
  end
  return cur
end

local function buildInstanceTree(root, depthOpt, maxNodesOpt, withPropsOpt, maxChildrenOpt)
  -- Function-local (not top-level): the chunk is near Luau's 200-register cap.
  local SCALAR_PROP_NAMES = {
    "Brightness", "ClockTime", "FogEnd", "FogStart", "Gravity",
    "Text", "Visible", "Transparency", "CanCollide", "Anchored",
    "WalkSpeed", "JumpPower", "Health", "MaxHealth", "Value",
    "BackgroundTransparency", "Active", "Selectable", "DisplayOrder",
    "ZIndex", "LayoutOrder",
  }
  local depth = tonumber(depthOpt)
  if depth == nil then depth = 3 end
  if depth < 0 then depth = 0 end
  if depth > 10 then depth = 10 end
  local maxNodes = tonumber(maxNodesOpt)
  if maxNodes == nil then maxNodes = 300 end
  if maxNodes < 1 then maxNodes = 1 end
  if maxNodes > 10000 then maxNodes = 10000 end
 -- Per-node child cap : depth bounds levels, maxChildren bounds sibling
  -- fan-out at EVERY node. Default preserves the old unbounded behaviour.
  local maxChildren = tonumber(maxChildrenOpt)
  if maxChildren == nil then maxChildren = 10000 end
  if maxChildren < 0 then maxChildren = 0 end
  if maxChildren > 10000 then maxChildren = 10000 end

  local count = 0
  local truncated = false
  local build
  build = function(inst, d)
    count = count + 1
    local node = {
      name = instanceName(inst),
      class = instanceClass(inst),
      path = instancePath(inst),
    }
    if withPropsOpt then
      local props = {}
      for _, pn in ipairs(SCALAR_PROP_NAMES) do
        local okV, v = pcall(function() return inst[pn] end)
        if okV then
          local tv = type(v)
          if tv == "string" or tv == "number" or tv == "boolean" then props[pn] = v end
        end
      end
      if next(props) ~= nil then node.properties = props end
    end
    local kids = readonlyChildren(inst)
    local kidCount = #kids
    if d <= 0 then
      node.childCount = kidCount
      return node
    end
    local childCap = kidCount
    if childCap > maxChildren then
      childCap = maxChildren
      truncated = true
      node.childrenTruncated = true
    end
    node.childCount = kidCount
    local children = {}
    node.children = children
    for i = 1, childCap do
      if count >= maxNodes then
        truncated = true
        node.childrenTruncated = true
        break
      end
      table.insert(children, build(kids[i], d - 1))
    end
    return node
  end
  local tree = build(root, depth)
  tree.nodeCount = count
  tree.maxNodes = maxNodes
  tree.maxChildren = maxChildren
  tree.effectiveMaxNodes = maxNodes
  tree.effectiveMaxChildren = maxChildren
  tree.maxDepth = depth
  tree.effectiveDepth = depth
  tree.truncated = truncated == true
  return tree
end

local function getDescendantsList(root)
  local ok, descs = pcall(function() return root:GetDescendants() end)
  if not ok or type(descs) ~= "table" then
    error("failed to enumerate descendants: " .. tostringSafe(descs), 0)
  end
  return descs
end

local function isScriptClass(className)
  return className == "Script" or className == "LocalScript" or className == "ModuleScript"
end

local function collectScriptInstances()
  local gs = resolveName("getscripts")
  if isFunctionValue(gs) then
    local ok, res = pcall(gs)
    if ok and type(res) == "table" then
      local out = {}
      for i = 1, #res do
        if isInstanceValue(res[i]) then table.insert(out, res[i]) end
      end
      return out
    end
  end
  if GAME == nil then
    error("missing capability: getscripts (and game DataModel not available for fallback traversal)", 0)
  end
  local descs = getDescendantsList(GAME)
  local out = {}
  for i = 1, #descs do
    if isScriptClass(instanceClass(descs[i])) then
      table.insert(out, descs[i])
    end
  end
  return out
end

local function scriptEntry(inst)
  return { name = instanceName(inst), class = instanceClass(inst), path = instancePath(inst) }
end

----------------------------------------------------------------------
-- Job helpers
----------------------------------------------------------------------

local function packResults(...)
  return { n = select("#", ...), ... }
end

local function payloadTable(p)
  if type(p) == "table" then return p end
  return {}
end

local function numField(p, key, default)
  local v = tonumber(p[key])
  if v == nil then return default end
  return v
end

local function strField(p, key, default)
  local v = p[key]
  if type(v) == "string" then return v end
  if v == nil then return default end
  return tostringSafe(v)
end

local function requireFunction(name)
  local fn = resolveName(name)
  if not isFunctionValue(fn) then
    error("missing capability: " .. name, 0)
  end
  return fn
end

local function plainContains(haystack, needle)
  if needle == nil or needle == "" then return true end
  return string.find(tostringSafe(haystack), needle, 1, true) ~= nil
end

local function ciContains(haystack, needle)
  if needle == nil or needle == "" then return true end
  local h = string.lower(tostringSafe(haystack))
  local n = string.lower(tostringSafe(needle))
  return string.find(h, n, 1, true) ~= nil
end

----------------------------------------------------------------------
-- Jobs. Every handler capability-checks first and names the missing
-- capability in its error. A handler returns (value, logs?) or throws;
-- the dispatcher turns throws into {ok=false, error=...}.
----------------------------------------------------------------------

local HANDLERS = {}

HANDLERS.execute = function(payload)
  local loadstringFn = requireFunction("loadstring")
  local code = payload.code
  if type(code) ~= "string" then
    error("missing payload field: code (string expected)", 0)
  end
  local startSeq = STATE.consoleSeq
  local fn, loadErr = loadstringFn(code)
  if not isFunctionValue(fn) then
    -- Return (error-table, logs) instead of throwing so captured print/warn
    -- reach the caller on EVERY call, not only on success. dispatchJob
    -- converts __robloxMcpError tables back to the wire {ok=false,error}
    -- shape (logs preserved via the second return).
    local loadLogs = consoleSince(startSeq)
    return { __robloxMcpError = true, ok = false, error = "loadstring failed: " .. tostringSafe(loadErr), logs = loadLogs }, loadLogs
  end
  local res = packResults(pcall(fn))
  local logs = consoleSince(startSeq)
  if not res[1] then
    return { __robloxMcpError = true, ok = false, error = tostringSafe(res[2]), logs = logs }, logs
  end
  local numReturns = res.n - 1
  if numReturns <= 0 then
    return nil, logs
  elseif numReturns == 1 then
    return res[2], logs
  end
  local arr = {}
  for i = 2, res.n do
    arr[i - 1] = res[i]
  end
  return arr, logs
end

-- Canonical MCP name (executor_execute): same handler; logs are returned on
-- every call (success value, loadstring failure, and runtime error alike).
HANDLERS.executor_execute = HANDLERS.execute

-- compile: syntax-check only. loadstring is gated exactly like execute, and a
-- syntax error is a RESULT, not a throw ({compiled=false, error=...}) so the
-- caller gets compile-check UX. The produced chunk is NEVER invoked - not
-- directly, not inside pcall, not wrapped in a coroutine. A missing loadstring
-- capability still throws (capability gate), same as execute.
HANDLERS.compile = function(payload)
  local loadstringFn = requireFunction("loadstring")
  payload = payloadTable(payload)
  local code = payload.code
  if type(code) ~= "string" then
    error("missing payload field: code (string expected)", 0)
  end
  local fn, loadErr = loadstringFn(code)
  if not isFunctionValue(fn) then
    return { compiled = false, error = tostringSafe(loadErr) }
  end
  return { compiled = true }
end

local function jobInstanceTree(payload)
  payload = payloadTable(payload)
  local treeRoot = nil
  local treeRootMode = nil
  if payload.root == "gethui" then
    -- gethui_tree: resolve the executor's hidden UI container. Gated: the
    -- capability is never faked; call is pcall'd and the result type-checked.
    local gethuiFn = resolveName("gethui")
    if not isFunctionValue(gethuiFn) then
      error("missing capability: gethui", 0)
    end
    local okHui, hui = pcall(gethuiFn)
    if not okHui then
      error("gethui failed: " .. tostringSafe(hui), 0)
    end
    if not isInstanceValue(hui) then
      error("gethui returned non-Instance (" .. typeofSafe(hui) .. ")", 0)
    end
    treeRoot = hui
    treeRootMode = "gethui"
  else
    if GAME == nil then
      error("missing capability: game (DataModel global not available)", 0)
    end
    treeRoot = GAME
    -- Honor both payload.root and payload.path as the tree root (root wins
    -- when both are given); missing/empty falls back to the DataModel (game).
    local rootArg = payload.root
    if rootArg == nil or rootArg == "" then
      rootArg = payload.path
    end
    if rootArg ~= nil and rootArg ~= "" then
      treeRoot = resolveInstancePath(rootArg)
    end
  end
  -- maxDepth/maxChildren are the tool-schema names; depth/maxNodes are the
  -- legacy loader names. Accept both (new wins when both are present) and echo
  -- the effective values so a caller can never be fooled about the bounds.
  local depth = numField(payload, "maxDepth", numField(payload, "depth", 3))
  local maxChildren = numField(payload, "maxChildren", 10000)
  local maxNodes = numField(payload, "maxNodes", 10000)
  local tree = buildInstanceTree(treeRoot, depth, maxNodes, nil, maxChildren)
  if treeRootMode ~= nil then tree.root = treeRootMode end
  -- Echo the root actually traversed (additive): resolved full path, "game"
  -- for the DataModel default, or the gethui mode marker.
  if treeRootMode == "gethui" then
    tree.effectiveRoot = "gethui"
  elseif treeRoot == GAME then
    tree.effectiveRoot = "game"
  else
    tree.effectiveRoot = instancePath(treeRoot)
  end
  return tree
end
HANDLERS.instance_tree = jobInstanceTree
-- gethui_tree alias: same builder; a call without root defaults to "gethui".
HANDLERS.gethui_tree = function(payload)
  payload = payloadTable(payload)
  if payload.root == nil then payload.root = "gethui" end
  return jobInstanceTree(payload)
end

HANDLERS.instance_search = function(payload)
  payload = payloadTable(payload)
  if GAME == nil then
    error("missing capability: game (DataModel global not available)", 0)
  end
  local nameFilter = payload.name
  local classFilter = payload.className
  local query = payload.query
  -- maxResults is the tool-schema name; limit is the legacy loader name.
  local limit = numField(payload, "maxResults", numField(payload, "limit", 100000))
  if limit < 0 then
    error("invalid_argument: maxResults/limit must be >= 0 (got " .. tostring(limit) .. ")", 0)
  end
  limit = math.floor(limit)
  local descs = getDescendantsList(GAME)
  -- Bounded scan (A-L5): an unfiltered search over a huge place previously
  -- timed out at the bridge. Cap the scanned prefix deterministically and
  -- surface it (scanTruncated) instead of scanning without bound; totals
  -- then describe the scanned prefix only.
  local scanCap = 200000
  local scanLimit = math.min(#descs, scanCap)
  local out = {}
  local total = 0
  for i = 1, scanLimit do
    local inst = descs[i]
    local nm, cl = instanceName(inst), instanceClass(inst)
    local matches = true
    if nameFilter ~= nil and not plainContains(nm, tostringSafe(nameFilter)) then matches = false end
    if matches and classFilter ~= nil and cl ~= tostringSafe(classFilter) then matches = false end
    if matches and query ~= nil then
      local q = tostringSafe(query)
      if not ciContains(nm, q) and not ciContains(cl, q) then matches = false end
    end
    if matches then
      total = total + 1
      if #out < limit then
        table.insert(out, { name = nm, class = cl, path = instancePath(inst) })
      end
    end
  end
  -- Stable {value,totalCount,truncated} envelope (same contract as
  -- instance_find): totals are counted over the whole scan, never just the page.
  return {
    value = out, results = out, matches = out, count = #out,
    total = total, totalCount = total,
    truncated = total > #out or #descs > scanCap,
    limit = limit, scanned = scanLimit, scanCap = scanCap,
    scanTruncated = #descs > scanCap,
  }
end

----------------------------------------------------------------------
-- Explorer jobs: instance_properties / instance_find / class_histogram /
-- services_inventory. All read-only: no writes, no SetAttribute/AddTag,
-- no service creation. Every walk is bounded by a hard cap and reports
-- truncation explicitly. No property catalog is embedded here; tools
-- wiring passes an explicit property list in payload.properties.
----------------------------------------------------------------------

local EXPLORER_MAX_PROPS = 200
local EXPLORER_FIND_MAX_LIMIT = 500
local EXPLORER_FIND_MATCH_CAP = 10000
local EXPLORER_SCAN_CAP = 200000
-- Bounded snapshot cache for instance_find paging. Page N+1 reuses
-- the page-1 snapshot when root + every filter signature matches; TTL 30s,
-- refresh:true bypasses, at most 4 snapshots kept (LRU).
local INSTANCE_FIND_CACHE_TTL_MS = 30000
local INSTANCE_FIND_CACHE_CAP = 4
local INSTANCE_FIND_CACHE = newSnapshotCache(INSTANCE_FIND_CACHE_CAP)

-- Default known-service probe list copied from
-- (service_candidates_findservice_getservice).
-- Services only: this table is probed with FindService (never a creator call).
local DEFAULT_SERVICE_CANDIDATES = {
  "Workspace", "Lighting", "ReplicatedStorage", "ReplicatedFirst", "Players",
  "StarterGui", "StarterPack", "StarterPlayer", "TweenService",
  "MarketplaceService", "RunService", "SoundService", "CollectionService",
  "HttpService", "DataStoreService", "MemoryStoreService", "MessagingService",
  "TextChatService", "UserInputService", "PhysicsService",
  "ProximityPromptService", "GuiService", "Teams", "CoreGui",
  "VirtualInputManager", "ServerScriptService", "ServerStorage",
  "ReflectionService",
}

local function explorerSafeEq(a, b)
  local ok, eq = pcall(function() return a == b end)
  return ok and eq == true
end

-- Structural equality for serialized values (tables of primitives/tags).
local function explorerValuesEqual(a, b, depth)
  depth = depth or 0
  if depth > 6 then return false end
  if explorerSafeEq(a, b) then return true end
  if type(a) ~= "table" or type(b) ~= "table" then return false end
  local ka, kb = 0, 0
  for k, v in pairs(a) do
    ka = ka + 1
    if not explorerValuesEqual(v, b[k], depth + 1) then return false end
  end
  for _ in pairs(b) do kb = kb + 1 end
  return ka == kb
end

local function explorerValuesMatch(actual, expected)
  if explorerSafeEq(actual, expected) then return true end
  local sa = serializeValue(actual, 1, {})
  local sb = serializeValue(expected, 1, {})
  if sa == nil or sb == nil then return sa == nil and sb == nil end
  return explorerValuesEqual(sa, sb, 0)
end

-- Class filter uses IsA (hierarchy, e.g. "BasePart" matches Part/MeshPart);
-- falls back to exact ClassName only if IsA itself cannot be called.
local function explorerClassMatches(inst, className)
  local ok, isA = pcall(function() return inst:IsA(className) end)
  if ok then return isA == true end
  local okExact, exact = pcall(function() return inst.ClassName == className end)
  return okExact and exact == true
end

-- One property name from a ReflectionService/payload entry. Accepts a bare
-- string, a descriptor table with {Name=...} (ReflectionService docs shape) or
-- a lowercase {name=...} variant; trims and rejects empty/non-string.
local function explorerPropNameFromEntry(entry)
  if type(entry) == "string" then
    local n = trimString(entry)
    if n ~= "" then return n end
    return nil
  end
  if type(entry) == "table" then
    local raw = entry.Name
    if type(raw) ~= "string" then raw = entry.name end
    if type(raw) == "string" then
      local n = trimString(raw)
      if n ~= "" then return n end
    end
  end
  return nil
end

-- Accept a list of strings or descriptor tables (Name/name) OR a map keyed by
-- property name ({[propName]=descriptor|true}); trim, dedupe and cap.
local function explorerPropertyNamesFromTable(list, cap)
  local names, seen = {}, {}
  if type(list) ~= "table" then return names end
  local function add(entry)
    local n = explorerPropNameFromEntry(entry)
    if n ~= nil and not seen[n] then
      seen[n] = true
      table.insert(names, n)
    end
    return #names >= cap
  end
  -- Array shape first (ReflectionService documented shape, payload arrays).
  for i = 1, #list do
    if add(list[i]) then return names end
  end
  -- Map shape variance: {[propName] = descriptor} when the array part is empty.
  if #names == 0 then
    local keys = {}
    for k in pairs(list) do
      if type(k) == "string" then table.insert(keys, k) end
    end
    table.sort(keys)
    for i = 1, #keys do
      local descName = explorerPropNameFromEntry(list[keys[i]])
      if add(descName ~= nil and descName or keys[i]) then return names end
    end
  end
  return names
end

-- ReflectionService first (engine >= 671, security None), always pcall-probed:
-- the service is NotReplicated so it is acquired by name, and the returned
-- list can contain properties that error on index (each read is pcall'd
-- separately). Handles BOTH documented array-of-descriptors ({Name=...},
-- strings) and shape variance (lowercase name, map keyed by prop name).
-- Returns nil + reason when probing is not possible.
local function explorerReflectPropertyNames(className)
  if GAME == nil then return nil, "game unavailable" end
  local okSvc, svc = pcall(function() return GAME:GetService("ReflectionService") end)
  if not okSvc or svc == nil then
    return nil, "ReflectionService unavailable: " .. truncateString(tostringSafe(svc), 200)
  end
  local okProps, list = pcall(function() return svc:GetPropertiesOfClass(className) end)
  if not okProps or type(list) ~= "table" then
    return nil, "GetPropertiesOfClass failed: " .. truncateString(tostringSafe(list), 200)
  end
  local out, seen = {}, {}
  local function add(n)
    if n ~= nil and not seen[n] then
      seen[n] = true
      table.insert(out, n)
    end
  end
  for i = 1, #list do add(explorerPropNameFromEntry(list[i])) end
  if #out == 0 then
    -- Map-keyed shape: {[propName] = descriptor}. Sorted for determinism.
    local keys = {}
    for k in pairs(list) do
      if type(k) == "string" then table.insert(keys, k) end
    end
    table.sort(keys)
    for i = 1, #keys do
      local descName = explorerPropNameFromEntry(list[keys[i]])
      add(descName ~= nil and descName or keys[i])
    end
  end
  if #out == 0 then
    return nil, "GetPropertiesOfClass returned no properties for " .. tostringSafe(className)
  end
  return out, nil
end

-- [explorer:instance_properties] --------------------------------------
-- Resolve ONE target instance. target = { path } resolves through
-- resolveInstancePath; target = { name?, className? } scans descendants
-- and takes the FIRST match (unsorted engine order, documented); a target
-- string is treated as a path; flat payload.path/name/className accepted
-- too. With no selector at all the target is the DataModel (game).
local function explorerResolveTarget(payload)
  local target = payload.target
  if type(target) == "string" then target = { path = target } end
  if type(target) ~= "table" then target = {} end
  local pathStr = target.path
  if pathStr == nil then pathStr = payload.path end
  if type(pathStr) == "string" and trimString(pathStr) ~= "" then
    return resolveInstancePath(pathStr)
  end
  local nameSel = target.name
  if nameSel == nil then nameSel = payload.name end
  local classSel = target.className
  if classSel == nil then classSel = payload.className end
  if GAME == nil then
    error("missing capability: game (DataModel global not available)", 0)
  end
  if nameSel == nil and classSel == nil then return GAME end
  local descs = getDescendantsList(GAME)
  for i = 1, #descs do
    local inst = descs[i]
    local okMatch = true
    if nameSel ~= nil and instanceName(inst) ~= tostringSafe(nameSel) then okMatch = false end
    if okMatch and classSel ~= nil and not explorerClassMatches(inst, tostringSafe(classSel)) then
      okMatch = false
    end
    if okMatch then return inst end
  end
  error("no instance matches selector (name=" .. tostringSafe(nameSel)
    .. ", className=" .. tostringSafe(classSel) .. ")", 0)
end

HANDLERS.instance_properties = function(payload)
  payload = payloadTable(payload)
  if GAME == nil then
    error("missing capability: game (DataModel global not available)", 0)
  end
  local inst = explorerResolveTarget(payload)
  local className = instanceClass(inst)

  local maxProps = numField(payload, "maxProps", 100)
  maxProps = math.floor(maxProps)
  if maxProps < 1 then maxProps = 1 end
  if maxProps > EXPLORER_MAX_PROPS then maxProps = EXPLORER_MAX_PROPS end

  -- Property list: explicit payload.properties wins; otherwise try
  -- ReflectionService (unless useReflection=false); otherwise none (tools
  -- wiring passes the curated catalog list through payload.properties).
  local names, source, reflectionError = nil, nil, nil
  local payloadNames = explorerPropertyNamesFromTable(payload.properties, EXPLORER_MAX_PROPS)
  if #payloadNames > 0 then
    names = payloadNames
    source = "payload"
  else
    local useReflection = payload.useReflection
    if useReflection == nil then useReflection = true end
    if useReflection ~= false then
      names, reflectionError = explorerReflectPropertyNames(className)
      if names ~= nil then source = "reflection" end
    else
      reflectionError = "useReflection=false"
    end
    if names == nil then
      names = {}
      source = "none"
    end
  end

  local capped = {}
  local listTruncated = false
  for i = 1, #names do
    if #capped >= maxProps then
      listTruncated = true
      break
    end
    table.insert(capped, names[i])
  end

  local props = {}
  for i = 1, #capped do
    local prop = capped[i]
    -- Per-property pcall: the reflection list can include properties that
    -- error on index; record the error string per property, never throw.
    local okRead, v = pcall(function() return inst[prop] end)
    if okRead then
      props[prop] = {
        value = serializeValue(v, 1, {}),
        valueType = typeofSafe(v),
        isNil = v == nil,
      }
    else
      props[prop] = {
        error = truncateString(tostringSafe(v), 300),
        valueType = "error",
      }
    end
  end

  local out = {
    name = instanceName(inst),
    className = className,
    path = instancePath(inst),
    properties = props,
    propertySource = source,
    propertyCount = #capped,
    maxProps = maxProps,
    snapshotAt = osDateISO(),
  }
  if listTruncated then out.propertiesTruncated = true end
  if reflectionError ~= nil then out.reflectionError = reflectionError end
  return out
end

-- [explorer:instance_find] --------------------------------------------
-- Traversal is GetDescendants() + IsA filter (there is no per-class
-- descendants API to call). With tag given, CollectionService:GetTagged(tag) is the
-- candidate source (pcall-probed), filtered to descendants of root.
-- className matches via IsA (hierarchy); namePattern is a plain
-- case-insensitive substring (not a Lua pattern); attribute = {name,value?}
-- matches presence when value is omitted; propertyEquals = {property,value}
-- reads inst[property] in pcall and compares serialized values.
-- cursor is a simple offset (stringified integer) into the filtered match
-- list of THIS call's snapshot: restart-safe only while the game state is
-- unchanged, not a durable server-side cursor.
HANDLERS.instance_find = function(payload)
  payload = payloadTable(payload)
  if GAME == nil then
    error("missing capability: game (DataModel global not available)", 0)
  end
  local className = nil
  if payload.className ~= nil and tostringSafe(payload.className) ~= "" then
    className = tostringSafe(payload.className)
  end
  local namePattern = nil
  if type(payload.namePattern) == "string" and payload.namePattern ~= "" then
    namePattern = payload.namePattern
  end
  local tag = nil
  if type(payload.tag) == "string" and trimString(payload.tag) ~= "" then
    tag = trimString(payload.tag)
  end
  local attribute = nil
  if type(payload.attribute) == "table" and type(payload.attribute.name) == "string"
    and payload.attribute.name ~= "" then
    attribute = payload.attribute
  end
  local propertyEquals = nil
  if type(payload.propertyEquals) == "table" and type(payload.propertyEquals.property) == "string"
    and payload.propertyEquals.property ~= "" then
    propertyEquals = payload.propertyEquals
  end

  local limit = numField(payload, "limit", 100000)
  if limit < 1 then limit = 1 end
  if limit > EXPLORER_FIND_MAX_LIMIT then limit = EXPLORER_FIND_MAX_LIMIT end
  limit = math.floor(limit)
  local cursor = math.floor(numField(payload, "cursor", 0))
  if cursor < 0 then cursor = 0 end

  local root = GAME
  local rootPath = "game"
  if type(payload.rootPath) == "string" and trimString(payload.rootPath) ~= "" then
    root = resolveInstancePath(payload.rootPath)
    rootPath = payload.rootPath
  end

  -- Bounded snapshot cache. Paging must not re-scan the whole
  -- descendant list per page: the key covers root + every filter, while
  -- limit/cursor only page the cached match list, so page N+1 returns exactly
  -- the same rows as a fresh scan of a stable tree. TTL 30s, LRU cap 4,
  -- refresh:true forces a rescan (never returns stale data after refresh).
  local cacheNow = osClockMs()
  local refresh = payload.refresh == true
  local sigParts = { "instance_find", rootPath, className or "", namePattern or "", tag or "" }
  if attribute ~= nil then
    sigParts[#sigParts + 1] = "attribute"
    sigParts[#sigParts + 1] = attribute.name
    sigParts[#sigParts + 1] = attribute.value
  else
    sigParts[#sigParts + 1] = "attribute:"
  end
  if propertyEquals ~= nil then
    sigParts[#sigParts + 1] = "propertyEquals"
    sigParts[#sigParts + 1] = propertyEquals.property
    sigParts[#sigParts + 1] = propertyEquals.value
  else
    sigParts[#sigParts + 1] = "propertyEquals:"
  end
  local cacheKey = snapshotSig(sigParts)
  local cachedEntry = nil
  if not refresh then
    cachedEntry = snapshotCacheGet(INSTANCE_FIND_CACHE, cacheKey, INSTANCE_FIND_CACHE_TTL_MS, cacheNow)
  end

  local matches, totalSeen, scanTruncated, matchCapReached, snapshotAt, cachedFlag, cacheAgeMs, snapshotId
  if cachedEntry ~= nil then
    matches = cachedEntry.matches
    totalSeen = tonumber(cachedEntry.totalSeen) or 0
    scanTruncated = cachedEntry.scanTruncated == true
    matchCapReached = cachedEntry.matchCapReached == true
    snapshotAt = cachedEntry.snapshotAt
    snapshotId = cachedEntry.snapshotId
    cacheAgeMs = cachedEntry.ageMs or 0
    cachedFlag = true
  else
    local candidates = nil
    local candidateTruncated = false
    if tag ~= nil then
      local okCs, cs = pcall(function() return GAME:FindService("CollectionService") end)
      if not okCs or cs == nil then
        error("missing capability: CollectionService (" .. tostringSafe(cs) .. ")", 0)
      end
      local okTag, tagged = pcall(function() return cs:GetTagged(tag) end)
      if not okTag or type(tagged) ~= "table" then
        error("CollectionService:GetTagged failed: " .. tostringSafe(tagged), 0)
      end
      candidates = tagged
      if #candidates > EXPLORER_SCAN_CAP then candidateTruncated = true end
    else
      candidates = getDescendantsList(root)
    end

    matches = {}
    totalSeen = 0
    scanTruncated = candidateTruncated
    matchCapReached = false
    for i = 1, #candidates do
      if totalSeen >= EXPLORER_SCAN_CAP then
        scanTruncated = true
        break
      end
      local inst = candidates[i]
      if isInstanceValue(inst) then
        totalSeen = totalSeen + 1
        local ok = true
        if tag ~= nil and inst ~= root then
          -- GetTagged can include instances outside the DataModel or outside
          -- the requested root: keep only descendants of root.
          local okDesc, isDesc = pcall(function() return inst:IsDescendantOf(root) end)
          if not okDesc or isDesc ~= true then ok = false end
        end
        if ok and className ~= nil and not explorerClassMatches(inst, className) then ok = false end
        if ok and namePattern ~= nil and not ciContains(instanceName(inst), namePattern) then ok = false end
        if ok and attribute ~= nil then
          local okAttr, actual = pcall(function() return inst:GetAttribute(attribute.name) end)
          if not okAttr or actual == nil then
            ok = false
          elseif attribute.value ~= nil then
            ok = explorerValuesMatch(actual, attribute.value)
          end
        end
        if ok and propertyEquals ~= nil then
          local okRead, actual = pcall(function() return inst[propertyEquals.property] end)
          if not okRead then
            ok = false
          elseif not explorerValuesMatch(actual, propertyEquals.value) then
            ok = false
          end
        end
        if ok then
          table.insert(matches, {
            name = instanceName(inst),
            className = instanceClass(inst),
            path = instancePath(inst),
          })
          if #matches >= EXPLORER_FIND_MATCH_CAP then
            matchCapReached = true
            break
          end
        end
      end
    end
    snapshotAt = osDateISO()
    local stored = snapshotCachePut(INSTANCE_FIND_CACHE, cacheKey, {
      matches = matches,
      totalSeen = totalSeen,
      scanTruncated = scanTruncated,
      matchCapReached = matchCapReached,
      snapshotAt = snapshotAt,
    }, cacheNow)
    snapshotId = stored ~= nil and stored.snapshotId or nil
    cachedFlag = false
  end

  local totalMatches = #matches
  local page = {}
  local pageStart = cursor + 1
  local pageEnd = pageStart + limit - 1
  if pageEnd > totalMatches then pageEnd = totalMatches end
  for i = pageStart, pageEnd do table.insert(page, matches[i]) end
  local nextCursor = nil
  if pageEnd < totalMatches then nextCursor = tostring(pageEnd) end

  local out = {
    matches = page,
    totalSeen = totalSeen,
    totalMatches = totalMatches,
    limit = limit,
    cursor = tostring(cursor),
    truncated = (scanTruncated or matchCapReached),
    cursorNote = "offset into the filtered matches of this snapshot; stale if the tree changes",
    snapshotAt = snapshotAt,
    cached = cachedFlag,
    snapshotId = snapshotId,
    cacheTtlMs = INSTANCE_FIND_CACHE_TTL_MS,
    cacheCap = INSTANCE_FIND_CACHE_CAP,
    refresh = refresh,
  }
  if cachedFlag then out.cacheAgeMs = cacheAgeMs end
  if nextCursor ~= nil then out.nextCursor = nextCursor end
  if scanTruncated then out.scanTruncated = true end
  if matchCapReached then out.matchCapReached = true end
  return out
end

-- [explorer:class_histogram] ------------------------------------------
-- ONE GetDescendants() pass over game (or payload.rootPath subtree), capped
-- at maxNodes (default/cap 200000). Counts ClassName only (exact class
-- buckets, no IsA roll-up). byService attributes each counted instance to
-- the top-level child of the scope root that contains it (a service when
-- root is game; a top-level child for a subtree) by walking Parent, bounded
-- to 64 hops. COUNTS ONLY: no instance references are returned.
HANDLERS.class_histogram = function(payload)
  payload = payloadTable(payload)
  if GAME == nil then
    error("missing capability: game (DataModel global not available)", 0)
  end
  local root = GAME
  local scope = "game"
  if type(payload.rootPath) == "string" and trimString(payload.rootPath) ~= "" then
    root = resolveInstancePath(payload.rootPath)
    scope = payload.rootPath
  end
  local cap = math.floor(numField(payload, "maxNodes", EXPLORER_SCAN_CAP))
  if cap < 1 then cap = 1 end
  if cap > EXPLORER_SCAN_CAP then cap = EXPLORER_SCAN_CAP end

  local okList, descs = pcall(function() return root:GetDescendants() end)
  if not okList or type(descs) ~= "table" then
    error("failed to enumerate descendants: " .. tostringSafe(descs), 0)
  end

  local byClass, byService = {}, {}
  local scanned = 0
  local limit = #descs
  local truncated = false
  if limit > cap then
    limit = cap
    truncated = true
  end
  for i = 1, limit do
    local inst = descs[i]
    scanned = scanned + 1
    local cl = instanceClass(inst)
    byClass[cl] = (byClass[cl] or 0) + 1
    local top = inst
    local steps = 0
    while steps < 64 do
      steps = steps + 1
      local par = instanceParent(top)
      if par == nil or par == root then break end
      top = par
    end
    local bucket = instanceName(top)
    if bucket == "" then bucket = instanceClass(top) end
    byService[bucket] = (byService[bucket] or 0) + 1
  end

  return {
    scope = scope,
    total = scanned,
    descendantsCount = #descs,
    byClass = byClass,
    byService = byService,
    scanned = scanned,
    cap = cap,
    truncated = truncated,
    snapshotAt = osDateISO(),
  }
end

-- [explorer:services_inventory] ---------------------------------------
-- Probes the default candidate list (or payload.services) with
-- FindService ONLY, each in pcall: side-effect free, returns nil for a
-- valid-but-not-created service and throws for an invalid class name.
-- Presence is client-side only; server-only / not-replicated services can
-- be absent here.
HANDLERS.services_inventory = function(payload)
  payload = payloadTable(payload)
  if GAME == nil then
    error("missing capability: game (DataModel global not available)", 0)
  end
  local names, seen = {}, {}
  local source = "default"
  local requested = payload.services
  if type(requested) == "table" and #requested > 0 then
    source = "payload"
    for i = 1, #requested do
      local n = requested[i]
      if type(n) == "string" then
        n = trimString(n)
        if n ~= "" and not seen[n] and #names < 200 then
          seen[n] = true
          table.insert(names, n)
        end
      end
    end
  else
    for i = 1, #DEFAULT_SERVICE_CANDIDATES do
      local n = DEFAULT_SERVICE_CANDIDATES[i]
      if not seen[n] then
        seen[n] = true
        table.insert(names, n)
      end
    end
  end

  local present, absent = {}, {}
  for i = 1, #names do
    local n = names[i]
    local ok, svc = pcall(function() return GAME:FindService(n) end)
    if ok and svc ~= nil then
      table.insert(present, { name = n, className = instanceClass(svc) })
    elseif ok then
      table.insert(absent, { name = n, reason = "FindService returned nil (not created in this client)" })
    else
      table.insert(absent, { name = n, reason = truncateString(tostringSafe(svc), 300) })
    end
  end

  return {
    present = present,
    absent = absent,
    probed = #names,
    presentCount = #present,
    absentCount = #absent,
    source = source,
    note = "client-side presence only; server-only and not-replicated services may be absent",
    snapshotAt = osDateISO(),
  }
end

-- Loader-common (LC) helpers for network/registry/connections resolution.
-- Exactly ONE new top-level local (LC): every helper hangs off this table so
-- the chunk stays under Luau's 200-register cap. All helpers are pcall-safe
-- and capability-gated by their callers.
local LC = {}

-- Upvalues of a Luau function via the executor's getupvalues (UNC) or
-- debug.getupvalues. Returns a table (index -> value) or nil when the API is
-- absent/failing. Never calls the function.
LC.upvaluesOf = function(fn)
  if not isFunctionValue(fn) then return nil end
  local gu = resolveName("getupvalues")
  if gu == nil and type(debug) == "table" then gu = debug.getupvalues end
  if gu == nil then gu = resolveName("debug.getupvalues") end
  if not isFunctionValue(gu) then return nil end
  local ok, ups = pcall(gu, fn)
  if ok and type(ups) == "table" then return ups end
  return nil
end

-- Function-handle store. Handles are the stable way to name a closure across
-- jobs (connections_of -> upvalues/function_info/script_decompile). The map
-- is a bounded STRONG map (cap 512, evict oldest seq): a weak-key table would
-- let a closure that only the table still references vanish, turning a valid
-- handle into a silent miss instead of a deterministic eviction.
LC.FUNCTION_HANDLE_CAP = 512

LC.functionHandles = function()
  if type(STATE.functionHandles) ~= "table" then STATE.functionHandles = {} end
  if type(STATE.functionHandleSeq) ~= "number" then STATE.functionHandleSeq = 0 end
  return STATE.functionHandles
end

LC.registerFunction = function(fn)
  if not isFunctionValue(fn) then return nil end
  local handles = LC.functionHandles()
  -- Identity first: the same closure keeps ONE handle across calls so a
  -- handle minted by connections_of matches the one upvalues/function_info
  -- report for the same function.
  for h, rec in pairs(handles) do
    local stored = type(rec) == "table" and rec.fn or rec
    if stored == fn then return h end
  end
  STATE.functionHandleSeq = STATE.functionHandleSeq + 1
  local seq = STATE.functionHandleSeq
  local handle = "fn_" .. tostring(seq)
  handles[handle] = { fn = fn, seq = seq }
  local count = 0
  for _ in pairs(handles) do count = count + 1 end
  if count > LC.FUNCTION_HANDLE_CAP then
    local oldestHandle, oldestSeq = nil, nil
    for h, rec in pairs(handles) do
      local s = type(rec) == "table" and tonumber(rec.seq) or 0
      if oldestSeq == nil or s < oldestSeq then oldestHandle, oldestSeq = h, s end
    end
    if oldestHandle ~= nil and oldestHandle ~= handle then handles[oldestHandle] = nil end
  end
  return handle
end

-- Resolve a function from a payload: functionHandle (or an fn_* handle),
-- registry handle/index + member, instance path + member/signal connection,
-- or global name[+member] -- the same resolution HANDLERS.upvalues uses.
-- Unknown/evicted handles error naming the handle; there is no silent
-- re-search, because a different closure would be the wrong answer.
LC.resolveFunction = function(payload)
  payload = payloadTable(payload)
  local handle = payload.functionHandle
  if handle == nil and type(payload.handle) == "string" and string.sub(payload.handle, 1, 3) == "fn_" then
    handle = payload.handle
  end
  if handle == nil and type(payload.alias) == "string" and string.sub(payload.alias, 1, 3) == "fn_" then
    handle = payload.alias
  end
  if handle ~= nil then
    local handles = LC.functionHandles()
    local rec = type(handle) == "string" and handles[handle] or nil
    local fn = nil
    if rec ~= nil then fn = type(rec) == "table" and rec.fn or rec end
    if not isFunctionValue(fn) then
      error("function handle '" .. tostringSafe(handle) .. "' is not minted in this client session "
        .. "(handles are per-client and capped at " .. tostring(LC.FUNCTION_HANDLE_CAP)
        .. "; re-mint it with connections_of/search_gc/upvalues/function_protos)", 0)
    end
    return fn, "function-handle:" .. tostringSafe(handle)
  end
  local fn, source = nil, "unresolved"
  local hasHandle = type(payload.handle) == "string" or type(payload.alias) == "string"
  local hasIndex = payload.index ~= nil
  if hasHandle or hasIndex then
    local member = payload.member or payload.keyName or payload.functionName or payload.name
    if member == nil and payload.index == nil then member = payload.key end
    local entry = LC.findRegistryEntry(payload)
    if entry == nil and hasHandle and not hasIndex then
      entry = LC.findRegistryEntry({ index = payload.handle or payload.alias })
    end
    if type(entry) ~= "table" then
      error("function resolution failed: registry entry for handle '" .. tostringSafe(payload.handle or payload.alias)
        .. "' not found (pass the reg_* handle from registry_table)", 0)
    end
    if type(member) ~= "string" or member == "" then
      error("function resolution failed: registry entry resolved but no member given (member:'FireServer' style required)", 0)
    end
    local v = rawget(entry, member)
    if not isFunctionValue(v) then
      error("function resolution failed: registry member '" .. member .. "' is " .. typeofSafe(v) .. ", not a function", 0)
    end
    fn, source = v, "registry-handle:" .. member
  elseif type(payload.path) == "string" or type(payload.remotePath) == "string" or type(payload.target) == "string" then
    local inst = LC.resolveRemoteInstance(payload)
    if inst ~= nil then
      local member = payload.member or payload.functionName or payload.event or payload.signal
      if type(member) == "string" and member ~= "" then
        local v = safeIndex(inst, member)
        if typeofSafe(v) == "RBXScriptSignal" then
          local gcFn = resolveName("getconnections") or resolveName("getsignalconnections")
          if isFunctionValue(gcFn) then
            local okC, conns = pcall(gcFn, v)
            local cidx = math.floor(numField(payload, "connectionIndex", 1))
            if okC and type(conns) == "table" and conns[cidx] ~= nil then
              local conn = conns[cidx]
              fn = safeIndex(conn, "Function") or safeIndex(conn, "function")
              source = "signal-connection:" .. member .. "[" .. tostring(cidx) .. "]"
            end
          end
        else
          fn, source = v, "instance-member:" .. member
        end
      end
    end
  elseif type(payload.name) == "string" then
    fn = resolveName(payload.name)
    source = "global:" .. payload.name
    local member = payload.member or payload.keyName
    if type(member) == "string" and type(fn) == "table" then
      fn = safeIndex(fn, member)
      source = source .. "." .. member
    end
  end
  if not isFunctionValue(fn) then
    error("function resolution failed: could not resolve a function (need functionHandle, registry handle+member, path+member/signal+connectionIndex, or name[+member])", 0)
  end
  return fn, source
end

-- Hook registry (hook_inventory): one entry per hook the loader itself
-- installs. Inventory only -- the loader installs no hook on request; AI
-- scripts opt in via getgenv().__ROBLOX_MCP_HOOKS__[id] = {restore, fired}.
LC.hookRegistry = function()
  if type(STATE.hookRegistry) ~= "table" then STATE.hookRegistry = {} end
  if type(STATE.hookSeq) ~= "number" then STATE.hookSeq = 0 end
  return STATE.hookRegistry
end

LC.registerHook = function(kind, id)
  local registry = LC.hookRegistry()
  local hookId = id
  if hookId == nil then
    STATE.hookSeq = STATE.hookSeq + 1
    hookId = "loader_" .. tostring(kind) .. "_" .. tostring(STATE.hookSeq)
  end
  local existing = registry[hookId]
  local entry = type(existing) == "table" and existing or { id = hookId, kind = kind, owner = "loader" }
  entry.id = hookId
  entry.kind = kind
  entry.owner = "loader"
  entry.active = true
  if type(existing) ~= "table" then
    entry.installedAt = osClockMs()
    entry.installedAtIso = osDateISO()
  end
  registry[hookId] = entry
  return hookId
end

LC.setHookActive = function(hookId, active)
  if hookId == nil then return end
  local registry = LC.hookRegistry()
  local entry = registry[hookId]
  if type(entry) == "table" then entry.active = active == true end
end

-- Safe serialized graph for upvalues/registry entries: depth-capped (4),
-- per-table key-capped (50), cycle-safe, functions expanded to their upvalue
-- graphs (depth < 3), Instances reduced to {__instance,class,path}.
LC.serializeGraph = function(v, depth, seen)
  depth = depth or 0
  seen = seen or {}
  if v == nil then return nil end
  local tv = type(v)
  if tv == "boolean" or tv == "number" then return v end
  if tv == "string" then return truncateString(v, 2000) end
  local typeName = typeofSafe(v)
  if typeName == "Instance" then
    return { __instance = instanceName(v), class = instanceClass(v), path = instancePath(v) }
  end
  if isFunctionValue(v) then
    if seen[v] then return { __type = "function", cycle = true, value = tostringSafe(v) } end
    local outF = { __type = "function", value = tostringSafe(v), functionHandle = LC.registerFunction(v) }
    if depth < 3 then
      seen[v] = true
      local ups = LC.upvaluesOf(v)
      if type(ups) == "table" then
        local ulist = {}
        for uk, uv in pairs(ups) do
          ulist[#ulist + 1] = { index = tostringSafe(uk), value = LC.serializeGraph(uv, depth + 1, seen) }
          if #ulist >= 20 then break end
        end
        outF.upvalues = ulist
        outF.upvalueCount = #ulist
      end
      seen[v] = nil
    end
    return outF
  end
  if tv ~= "table" then
    return { __type = typeName, value = truncateString(tostringSafe(v), 500) }
  end
  if depth > 4 then return { __type = "table", truncated = true, reason = "max depth 4" } end
  if seen[v] then return { __type = "table", cycle = true } end
  seen[v] = true
  local out = { __type = "table" }
  local count, capped = 0, false
  for k, val in pairs(v) do
    count = count + 1
    if count > 50 then capped = true; break end
    local key = type(k) == "string" and k or tostringSafe(k)
    local sv = LC.serializeGraph(val, depth + 1, seen)
    if sv ~= nil then out[key] = sv end
  end
  if capped then out.truncated = true end
  seen[v] = nil
  return out
end

-- The executor registry table (getreg / debug.getregistry), or nil.
LC.registry = function()
  local regFn = resolveName("getreg") or (type(debug) == "table" and debug.getregistry or nil)
  if not isFunctionValue(regFn) then return nil end
  local ok, reg = pcall(regFn)
  if ok and type(reg) == "table" then return reg end
  return nil
end

-- Logical-name map for remotes whose Instance.Name was blanked by the game
-- (Communication.Events children renamed to ""/garbage at runtime). Resolved
-- from the LIVE Network module: its handler table and the upvalues of its
-- functions map logical names -> remote Instances. Deliberately scans by
-- module name/shape (ModuleScript named "Network", registry tables holding
-- FireServer) -- never a hardcoded registry index, which shifts whenever an
-- executor or game update reorders the registry.
LC.networkNameMap = function()
  local byInstance, byName = {}, {}
  local function note(logical, inst)
    if type(logical) == "string" and trimString(logical) ~= "" and isInstanceValue(inst) then
      byInstance[inst] = logical
      if byName[logical] == nil then byName[logical] = inst end
    end
  end
  local function walkTable(t, depth, seen)
    if type(t) ~= "table" or depth > 3 or seen[t] then return end
    seen[t] = true
    for k, val in pairs(t) do
      if isInstanceValue(val) then
        note(k, val)
      elseif type(val) == "table" then
        walkTable(val, depth + 1, seen)
      elseif isFunctionValue(val) then
        -- Handler functions close over the real remote tables: inspect their
        -- upvalues (and upvalue tables) for blanked -> logical mappings.
        local ups = LC.upvaluesOf(val)
        if type(ups) == "table" then
          for _, uv in pairs(ups) do
            if isInstanceValue(uv) then note(k, uv)
            elseif type(uv) == "table" then walkTable(uv, depth + 1, seen) end
          end
        end
      end
    end
    seen[t] = nil
  end
  -- 1) Live Network ModuleScript(s) by name (Communication.Network & friends):
  --    require() reads the module's CURRENT handler/upvalue tables live.
  if GAME ~= nil then
    local okD, descs = pcall(getDescendantsList, GAME)
    if okD and type(descs) == "table" then
      for i = 1, #descs do
        if instanceName(descs[i]) == "Network" and instanceClass(descs[i]) == "ModuleScript" then
          local mod = descs[i]
          local okReq, modTbl = pcall(function() return require(mod) end)
          if okReq and type(modTbl) == "table" then
            walkTable(modTbl, 0, {})
          elseif okReq and isFunctionValue(modTbl) then
            local ups = LC.upvaluesOf(modTbl)
            if type(ups) == "table" then
              for _, uv in pairs(ups) do
                if type(uv) == "table" then walkTable(uv, 0, {}) end
              end
            end
          end
        end
      end
    end
  end
  -- 2) Shape-scan fallback: registry tables exposing a FireServer handler are
  --    the game's network library (Communication.Events owner). Keyed on the
  --    FireServer member presence only -- no positional/index assumption.
  local reg = LC.registry()
  if type(reg) == "table" then
    local scanned = 0
    for _, entry in pairs(reg) do
      scanned = scanned + 1
      if scanned > 20000 then break end
      if type(entry) == "table" and rawget(entry, "FireServer") ~= nil then
        walkTable(entry, 0, {})
      end
    end
  end
  return byInstance, byName
end

-- Resolve a remote from any alias payload: direct path/remotePath first,
-- then the live Network name map (blanked final segments), then a UNIQUE
-- descendant by exact name or unique path suffix. Ambiguous bare names
-- return nil (caller errors) instead of silently picking a different remote.
LC.resolveRemoteInstance = function(payload)
  if GAME == nil then return nil end
  local raw = payload.path or payload.remotePath or payload.name or payload.remote or payload.target
  if type(raw) ~= "string" then return nil end
  raw = trimString(raw)
  if raw == "" then return nil end
  local okRes, instDirect = pcall(resolveInstancePath, raw)
  if okRes and isInstanceValue(instDirect) then return instDirect end
  local byInstance, byName = LC.networkNameMap()
  if byName[raw] ~= nil then return byName[raw] end
  local parentPath, lastSeg = string.match(raw, "^(.*)%.([^%.]+)$")
  if parentPath ~= nil and byName[lastSeg] ~= nil then
    local okP, parentInst = pcall(resolveInstancePath, parentPath)
    if okP and isInstanceValue(parentInst) then
      local mappedPath = instancePath(byName[lastSeg])
      if string.sub(mappedPath, 1, #parentPath) == parentPath then return byName[lastSeg] end
    elseif not okP then
      return byName[lastSeg]
    end
  end
  -- A full "game...." path was already conclusively resolved (or not) by
  -- resolveInstancePath above; do not fall back to a full-game scan for it.
  -- That scan computed instancePath for EVERY descendant (O(n^2) on large
  -- games) and froze clients for tens of seconds on a missing remote.
  if string.sub(raw, 1, 5) == "game." then return nil end
  local okD, descs = pcall(getDescendantsList, GAME)
  if okD and type(descs) == "table" then
    local found, count = nil, 0
    for i = 1, #descs do
      if instanceName(descs[i]) == raw then found = descs[i]; count = count + 1 end
    end
    if count == 1 then return found end
    if count > 1 then return nil end
    -- Suffix match: only a descendant whose NAME equals the final path
    -- segment can have a path ending in `raw`. Computing instancePath for
    -- every descendant was the client-freeze bug; cap the expensive work.
    local lastSeg = string.match(raw, "([^%.]+)$") or raw
    local found2, count2 = nil, 0
    local pathComputations = 0
    for j = 1, #descs do
      local d = descs[j]
      if instanceName(d) == lastSeg then
        pathComputations = pathComputations + 1
        if pathComputations > 100 then break end
        local p = instancePath(d)
        if string.sub(p, -#raw) == raw then
          found2 = d
          count2 = count2 + 1
        end
      end
    end
    if count2 == 1 then return found2 end
  end
  return nil
end

-- True when a script path lives under a Players character model
-- (game.Players.<user>.Character.*): per-character clones/duplicates of the
-- same live script, excludable from script_list/script_grep scans.
LC.isCharacterPath = function(path)
  if type(path) ~= "string" then return false end
  if string.sub(path, 1, 13) ~= "game.Players." then return false end
  if string.find(path, ".Character.", 1, true) ~= nil then return true end
  if string.find(path, ".Character[", 1, true) ~= nil then return true end
  return false
end

-- Stable serialized handles for registry entries (registry_table): the map
-- lives on STATE so a handle minted by one job resolves in later jobs
-- without the caller re-walking the registry/upvalues by hand.
LC.registryHandles = function()
  if type(STATE.registryHandles) ~= "table" then STATE.registryHandles = {} end
  if type(STATE.registryHandleSeq) ~= "number" then STATE.registryHandleSeq = 0 end
  return STATE.registryHandles
end

LC.handleForEntry = function(entry, idx)
  local handles = LC.registryHandles()
  for h, e in pairs(handles) do
    if e == entry then return h end
  end
  STATE.registryHandleSeq = STATE.registryHandleSeq + 1
  local handle = "reg_" .. tostring(STATE.registryHandleSeq) .. ":" .. tostringSafe(idx)
  handles[handle] = entry
  return handle
end

-- Find a registry entry by stored handle/alias, by a registry_find index/key
-- (stringified or numeric; tried raw, numeric, then string form), or by the
-- registry_find key set (first table holding ALL wanted keys).
LC.findRegistryEntry = function(payload)
  local handles = LC.registryHandles()
  if type(payload.handle) == "string" and handles[payload.handle] ~= nil then
    return handles[payload.handle], payload.handle
  end
  if type(payload.alias) == "string" and handles[payload.alias] ~= nil then
    return handles[payload.alias], payload.alias
  end
  local reg = LC.registry()
  if reg == nil then return nil, nil end
  local idx = payload.index
  if idx == nil then idx = payload.key end
  if type(idx) == "string" or type(idx) == "number" then
    local entry = rawget(reg, idx)
    if entry == nil and type(idx) == "string" then
      local n = tonumber(idx)
      if n ~= nil then entry = rawget(reg, n) end
    end
    if entry == nil then entry = rawget(reg, tostring(idx)) end
    if entry ~= nil then return entry, LC.handleForEntry(entry, idx) end
  end
  local wanted = payload.keys
  if type(wanted) == "table" and #wanted > 0 then
    for ridx, entry in pairs(reg) do
      if type(entry) == "table" then
        local hasAll = true
        for i = 1, #wanted do
          if rawget(entry, wanted[i]) == nil then hasAll = false; break end
        end
        if hasAll then return entry, LC.handleForEntry(entry, ridx) end
      end
    end
  end
  return nil, nil
end

LC.countBlankedResolved = function(byInstance, descs)
  local n = 0
  for i = 1, #descs do
    if byInstance[descs[i]] ~= nil and trimString(instanceName(descs[i])) == "" then n = n + 1 end
  end
  return n
end

HANDLERS.remote_list = function(payload)
  payload = payloadTable(payload)
  if GAME == nil then error("missing capability: game (DataModel global not available)", 0) end
  local limit = numField(payload, "limit", 100000)
  if limit < 0 then error("invalid_argument: limit must be >= 0 (got " .. tostring(limit) .. ")", 0) end
  limit = math.floor(limit)
  -- Wish 4: offset/cursor pagination over the filtered list, applied AFTER
  -- the filter and the deterministic (path, name, class) sort below.
  local offset = pagingOffset(payload)
  local needle = nil
  if type(payload.filter) == "string" and trimString(payload.filter) ~= "" then needle = trimString(payload.filter) end
  local byInstance = LC.networkNameMap()
  local descs = getDescendantsList(GAME)
  local all, total = {}, 0
  for i = 1, #descs do
    local cl = instanceClass(descs[i])
    if cl == "RemoteEvent" or cl == "UnreliableRemoteEvent" or cl == "RemoteFunction" then
      local logical = byInstance[descs[i]]
      local match = true
      if needle ~= nil then
        local rp = instancePath(descs[i])
        match = ciContains(instanceName(descs[i]), needle) or ciContains(rp, needle)
          or ciContains(cl, needle) or (logical ~= nil and ciContains(logical, needle))
      end
      if match then
        total = total + 1
        local rp = instancePath(descs[i])
        table.insert(all, { name = byInstance[descs[i]] or instanceName(descs[i]), remotePath = rp, path = rp, class = cl })
      end
    end
  end
  sortedByPathThenName(all)
  local out = {}
  local pageEnd = offset + limit
  if pageEnd > total then pageEnd = total end
  for i = offset + 1, pageEnd do table.insert(out, all[i]) end
  -- truncated keeps its legacy meaning (this page is smaller than the total);
  -- attachPaging adds hasMore/nextOffset as the paging truth for offset callers.
  local result = { remotes = out, network = out, total = total, totalCount = total, truncated = total > #out, filter = needle, blankedResolved = LC.countBlankedResolved(byInstance, descs) }
  return attachPaging(result, offset, #out, total)
end

-- network_list: DISTINCT Network-module view over the same live remote set.
-- remote_list is the raw DataModel view; this view resolves the logical names
-- the live Network library dispatches on, reports per-class counts and the
-- method/direction a call would take. Same filter/limit/fields contract, but
-- never a byte-identical alias of remote_list.
HANDLERS.network_list = function(payload)
  payload = payloadTable(payload)
  if GAME == nil then error("missing capability: game (DataModel global not available)", 0) end
  local limit = numField(payload, "limit", 100000)
  if limit < 0 then error("invalid_argument: limit must be >= 0 (got " .. tostring(limit) .. ")", 0) end
  limit = math.floor(limit)
  -- Same deterministic order + offset paging as remote_list (wish 4).
  local offset = pagingOffset(payload)
  local needle = nil
  if type(payload.filter) == "string" and trimString(payload.filter) ~= "" then needle = trimString(payload.filter) end
  local byInstance = LC.networkNameMap()
  local descs = getDescendantsList(GAME)
  local all, byClass = {}, {}
  for i = 1, #descs do
    local cl = instanceClass(descs[i])
    if cl == "RemoteEvent" or cl == "UnreliableRemoteEvent" or cl == "RemoteFunction" then
      local rp = instancePath(descs[i])
      local logical = byInstance[descs[i]]
      local liveName = instanceName(descs[i])
      local match = needle == nil
        or ciContains(liveName, needle) or ciContains(rp, needle) or ciContains(cl, needle)
        or (logical ~= nil and ciContains(logical, needle))
      if match then
        byClass[cl] = (byClass[cl] or 0) + 1
        table.insert(all, {
          name = logical or liveName, networkName = logical, liveName = liveName,
          remotePath = rp, path = rp, class = cl,
          method = cl == "RemoteFunction" and "InvokeServer" or "FireServer",
          -- Both methods are client-initiated: canonical direction is "out"
          -- (same convention as src/multi/remoteShadow.ts directionForMethod).
          direction = "out",
          blanked = trimString(liveName) == "",
        })
      end
    end
  end
  sortedByPathThenName(all)
  local total = #all
  local out = {}
  local pageEnd = offset + limit
  if pageEnd > total then pageEnd = total end
  for i = offset + 1, pageEnd do table.insert(out, all[i]) end
  local result = {
    view = "network-module", remotes = out, network = out,
    total = total, totalCount = total, truncated = total > #out,
    filter = needle, byClass = byClass,
    blankedResolved = LC.countBlankedResolved(byInstance, descs),
    note = "Network-module endpoint view (logical names resolved from the live Network library); remote_list is the raw DataModel view",
  }
  return attachPaging(result, offset, #out, total)
end

----------------------------------------------------------------------
-- remote_fire: fire a RemoteEvent (FireServer) or invoke a
-- RemoteFunction (InvokeServer) from the local client.
--
-- payload = { path: string, args?: array, invoke?: boolean, timeoutMs?: number }
--
-- Gating (checked BEFORE anything is called):
--   * path must resolve to an Instance via resolveInstancePath.
--   * invoke falsy -> IsA("RemoteEvent") (UnreliableRemoteEvent included).
--   * invoke true  -> IsA("RemoteFunction").
--   * args must be a dense array of <= REMOTE_FIRE_MAX_ARGS items whose
--     serialized size estimate fits REMOTE_FIRE_MAX_BYTES.
-- Bridge args arrive in serializer form ({__type="Vector3", x=..} etc.);
-- deserializeValue() is the inverse of serializeValue() for the tags in
-- REMOTE_DESERIALIZE_TAGS. Unknown tags error with the arg index.
-- FireServer/InvokeServer always run under pcall; InvokeServer is spawned
-- on its own thread and awaited up to timeoutMs (Luau cannot cancel a
-- yielding thread, so a timeout returns {fired=true, timedOut=true} and
-- leaves the invoke thread running).
--
-- Returns { fired: true, invoke: bool, method: "FireServer"|"InvokeServer",
--           path, class, argsCount, sizeEstimate } plus { result? } for
-- InvokeServer.
----------------------------------------------------------------------

local REMOTE_FIRE_MAX_ARGS = 32
local REMOTE_FIRE_MAX_BYTES = 65536
local REMOTE_FIRE_DEFAULT_TIMEOUT_MS = 5000
local REMOTE_FIRE_MAX_TIMEOUT_MS = 30000

-- Tags deserializeValue can rebuild. Anything else is a structured error.
local REMOTE_DESERIALIZE_TAGS = {
  "Vector3", "Vector2", "CFrame", "Color3", "UDim2", "UDim", "Rect",
  "Enum", "EnumItem", "BrickColor", "Instance",
}
local REMOTE_DESERIALIZE_TAG_SET = {}
for _i = 1, #REMOTE_DESERIALIZE_TAGS do
  REMOTE_DESERIALIZE_TAG_SET[REMOTE_DESERIALIZE_TAGS[_i]] = true
end

local DESER_TYPE_GETTERS = {
  Vector3 = function() return Vector3 end,
  Vector2 = function() return Vector2 end,
  CFrame = function() return CFrame end,
  Color3 = function() return Color3 end,
  UDim2 = function() return UDim2 end,
  UDim = function() return UDim end,
  Rect = function() return Rect end,
  BrickColor = function() return BrickColor end,
}

local function deserType(name)
  local direct = resolveName(name)
  if direct ~= nil then return direct end
  local getter = DESER_TYPE_GETTERS[name]
  if getter ~= nil then
    local ok, t = pcall(getter)
    if ok and t ~= nil then return t end
  end
  return nil
end

-- Enum / EnumItem: accepts {__type="EnumItem", name=item, value="Enum.Type.Item"}
-- (serializer form), {__type="Enum", enum=type, item=item} or
-- {__type="Enum", enum=type, name=item}.
local function deserEnumItem(spec, tag)
  local enumName = spec.enum
  local itemName = spec.item
  local full = spec.value
  local vEnum, vItem = nil, nil
  if type(full) == "string" and full ~= "" then
    local parts = {}
    for part in string.gmatch(full, "[^%.]+") do table.insert(parts, part) end
    if #parts >= 3 and parts[1] == "Enum" then
      vEnum, vItem = parts[2], parts[3]
    elseif #parts == 2 then
      vEnum, vItem = parts[1], parts[2]
    end
  end
  if type(spec.name) == "string" and spec.name ~= "" then
    if string.sub(spec.name, 1, 5) == "Enum." then
      if vEnum == nil then vEnum = string.match(spec.name, "^Enum%.([^%.]+)") end
      if vItem == nil then vItem = string.match(spec.name, "^Enum%.[^%.]+%.([^%.]+)") end
    elseif itemName == nil then
      -- Support two-part dotted names without the "Enum." prefix, e.g.
      -- {__type="EnumItem", name="KeyCode.E"} (enum inferred from the prefix).
      local dottedEnum, dottedItem = string.match(spec.name, "^([^%.]+)%.([^%.]+)$")
      if dottedEnum ~= nil and dottedItem ~= nil and (enumName == nil or enumName == dottedEnum) then
        if enumName == nil then enumName = dottedEnum end
        itemName = dottedItem
      else
        itemName = spec.name
      end
    end
  end
  enumName = enumName or vEnum
  itemName = itemName or vItem
  if type(enumName) ~= "string" or enumName == "" or type(itemName) ~= "string" or itemName == "" then
    error(tag .. " tag needs an enum name and an item name (got enum=" .. tostringSafe(enumName)
      .. ", item=" .. tostringSafe(itemName) .. ")", 0)
  end
  local enumLib = nil
  local okE, E = pcall(function() return Enum end)
  if okE then enumLib = E end
  if enumLib == nil then enumLib = resolveName("Enum") end
  if enumLib == nil then error("Enum is not available in this environment", 0) end
  local okTable, enumTable = pcall(function() return enumLib[enumName] end)
  if not okTable or enumTable == nil then error("Enum." .. enumName .. " is not available", 0) end
  local okItem, item = pcall(function() return enumTable[itemName] end)
  if not okItem or item == nil then error("Enum." .. enumName .. "." .. itemName .. " is not a valid EnumItem", 0) end
  return item
end

local DESERIALIZE_MAX_DEPTH = 8

-- Inverse of serializeValue for remote args: rebuilds Luau values from the
-- tagged tables the bridge sends back ({__type="Vector3", x..} etc.).
-- Primitives (string/number/boolean/nil) pass through; plain tables are
-- rebuilt recursively; unknown tags raise a structured error.
local deserializeValue
deserializeValue = function(v, depth)
  depth = depth or 0
  local tv = type(v)
  if v == nil or tv == "boolean" or tv == "number" or tv == "string" then
    return v
  end
  if tv ~= "table" then
    error("unsupported serialized value of type '" .. typeofSafe(v) .. "'", 0)
  end
  if depth > DESERIALIZE_MAX_DEPTH then
    error("serialized value nested deeper than " .. tostring(DESERIALIZE_MAX_DEPTH), 0)
  end
  local tag = v.__type
  if tag == nil and v.__instance ~= nil then tag = "Instance" end
  if tag ~= nil then
    if type(tag) ~= "string" or not REMOTE_DESERIALIZE_TAG_SET[tag] then
      error("unsupported serialized tag '" .. tostringSafe(tag) .. "' (supported: "
        .. table.concat(REMOTE_DESERIALIZE_TAGS, ", ") .. ")", 0)
    end
    if tag == "Vector3" then
      local ctor = deserType("Vector3")
      if ctor == nil then error("Vector3 is not available in this environment", 0) end
      return ctor.new(tonumber(v.x) or 0, tonumber(v.y) or 0, tonumber(v.z) or 0)
    elseif tag == "Vector2" then
      local ctor = deserType("Vector2")
      if ctor == nil then error("Vector2 is not available in this environment", 0) end
      return ctor.new(tonumber(v.x) or 0, tonumber(v.y) or 0)
    elseif tag == "CFrame" then
      local ctor = deserType("CFrame")
      if ctor == nil then error("CFrame is not available in this environment", 0) end
      local comps = v.components
      if type(comps) == "table" and #comps >= 12 then
        local c = {}
        for i = 1, 12 do
          local n = tonumber(comps[i])
          if n == nil or n ~= n then
            error("CFrame tag components[" .. tostring(i) .. "] is not a number", 0)
          end
          c[i] = n
        end
        return ctor.new(c[1], c[2], c[3], c[4], c[5], c[6], c[7], c[8], c[9], c[10], c[11], c[12])
      elseif comps ~= nil then
        error("CFrame tag components needs 12 numbers (got "
          .. tostring(type(comps) == "table" and #comps or type(comps)) .. ")", 0)
      end
      -- Position-only form (tools normalizeTaggedValue allows x,y,z without
      -- components). Missing/non-numeric fields error instead of silently
      -- becoming a zero CFrame.
      if tonumber(v.x) == nil or tonumber(v.y) == nil or tonumber(v.z) == nil then
        error("CFrame tag needs components[12] or numeric x,y,z", 0)
      end
      return ctor.new(tonumber(v.x) or 0, tonumber(v.y) or 0, tonumber(v.z) or 0)
    elseif tag == "Color3" then
      local ctor = deserType("Color3")
      if ctor == nil then error("Color3 is not available in this environment", 0) end
      local r, g, b = tonumber(v.r) or 0, tonumber(v.g) or 0, tonumber(v.b) or 0
      if (r > 1 or g > 1 or b > 1) and isFunctionValue(safeIndex(ctor, "fromRGB")) then
        return ctor.fromRGB(r, g, b)
      end
      return ctor.new(r, g, b)
    elseif tag == "UDim2" then
      local ctor = deserType("UDim2")
      if ctor == nil then error("UDim2 is not available in this environment", 0) end
      return ctor.new(tonumber(v.xScale) or 0, tonumber(v.xOffset) or 0,
        tonumber(v.yScale) or 0, tonumber(v.yOffset) or 0)
    elseif tag == "UDim" then
      local ctor = deserType("UDim")
      if ctor == nil then error("UDim is not available in this environment", 0) end
      return ctor.new(tonumber(v.scale) or 0, tonumber(v.offset) or 0)
    elseif tag == "Rect" then
      local ctor = deserType("Rect")
      if ctor == nil then error("Rect is not available in this environment", 0) end
      return ctor.new(tonumber(v.minX) or 0, tonumber(v.minY) or 0,
        tonumber(v.maxX) or 0, tonumber(v.maxY) or 0)
    elseif tag == "Enum" or tag == "EnumItem" then
      return deserEnumItem(v, tag)
    elseif tag == "BrickColor" then
      local ctor = deserType("BrickColor")
      if ctor == nil then error("BrickColor is not available in this environment", 0) end
      if v.number ~= nil then return ctor.new(tonumber(v.number) or 0) end
      if type(v.color) == "table" then return ctor.new(deserializeValue(v.color, depth + 1)) end
      error("BrickColor tag needs number or color", 0)
    elseif tag == "Instance" then
      local p = v.path
      if type(p) ~= "string" or trimString(p) == "" then
        error("Instance tag needs a non-empty path", 0)
      end
      local okPath, inst = pcall(resolveInstancePath, trimString(p))
      if not okPath then error("Instance tag path did not resolve: " .. tostringSafe(inst), 0) end
      if not isInstanceValue(inst) then error("Instance tag path is not an Instance: " .. trimString(p), 0) end
      return inst
    end
  end
  -- Plain table: rebuild recursively, keys preserved.
  local out = {}
  for k, val in pairs(v) do
    local tk = type(k)
    if tk ~= "string" and tk ~= "number" then
      error("table key type '" .. typeofSafe(k) .. "' cannot be deserialized", 0)
    end
    out[k] = deserializeValue(val, depth + 1)
  end
  return out
end

-- Rough JSON-wire byte estimate; stops walking once the budget is spent so a
-- hostile payload cannot make the loader walk forever.
local function estimateSerializedBytes(v, budget)
  budget = budget or REMOTE_FIRE_MAX_BYTES
  local total = 0
  local function walk(x, depth, seen)
    if total > budget then return end
    local tx = type(x)
    if x == nil then
      total = total + 4
    elseif tx == "boolean" then
      total = total + 5
    elseif tx == "number" then
      total = total + 20
    elseif tx == "string" then
      total = total + #x + 2
    elseif tx == "table" then
      if depth > 8 or seen[x] then
        total = total + 2
        return
      end
      seen[x] = true
      total = total + 2
      for k, val in pairs(x) do
        if total > budget then break end
        if type(k) == "string" then total = total + #k + 3 else total = total + 6 end
        walk(val, depth + 1, seen)
      end
      seen[x] = nil
    else
      total = total + 16
    end
  end
  walk(v, 0, {})
  return total
end

local unpackArgs = (table.unpack ~= nil) and table.unpack or unpack

HANDLERS.remote_fire = function(payload)
  payload = payloadTable(payload)
  if GAME == nil then
    error("missing capability: game (DataModel global not available)", 0)
  end
  -- Alias-tolerant addressing: canonical path, or remotePath/name/remote
  -- (legacy + network_list logical names, incl. blanked Communication.Events
  -- children resolved live via the Network module name map).
  local pathStr = payload.path
  if type(pathStr) ~= "string" or trimString(pathStr) == "" then pathStr = payload.remotePath end
  if type(pathStr) ~= "string" or trimString(pathStr) == "" then pathStr = payload.name end
  if type(pathStr) ~= "string" or trimString(pathStr) == "" then pathStr = payload.remote end
  if type(pathStr) ~= "string" or trimString(pathStr) == "" then
    error("missing payload field: path (non-empty string expected)", 0)
  end
  pathStr = trimString(pathStr)
  local okRes, inst = pcall(resolveInstancePath, pathStr)
  if not okRes or not isInstanceValue(inst) then
    local resolvedInst = LC.resolveRemoteInstance(payload)
    if resolvedInst ~= nil then
      inst = resolvedInst
      okRes = true
    elseif not okRes then
      error("remote_fire: " .. tostringSafe(inst), 0)
    end
  end
  if not isInstanceValue(inst) then
    error("remote_fire: path did not resolve to an Instance: " .. pathStr, 0)
  end
  local cls = instanceClass(inst)
  local invoke = payload.invoke == true
  local methodName = invoke and "InvokeServer" or "FireServer"
  if invoke then
    if not explorerClassMatches(inst, "RemoteFunction") then
      error("remote_fire: invoke=true requires a RemoteFunction (path " .. pathStr
        .. " is " .. tostringSafe(cls) .. ")", 0)
    end
  else
    if not explorerClassMatches(inst, "RemoteEvent") and cls ~= "UnreliableRemoteEvent" then
      error("remote_fire: invoke falsy requires a RemoteEvent (path " .. pathStr
        .. " is " .. tostringSafe(cls) .. ")", 0)
    end
  end

  local argsIn = payload.args
  if argsIn == nil then argsIn = {} end
  if type(argsIn) ~= "table" then
    error("remote_fire: args must be an array (table expected)", 0)
  end
  local argCount = 0
  for k in pairs(argsIn) do
    if type(k) ~= "number" or k < 1 or math.floor(k) ~= k then
      error("remote_fire: args must be a dense array (bad key " .. tostringSafe(k) .. ")", 0)
    end
    argCount = argCount + 1
  end
  if #argsIn ~= argCount then
    error("remote_fire: args must be a dense array (sparse keys)", 0)
  end
  if argCount > REMOTE_FIRE_MAX_ARGS then
    error("remote_fire: too many args (" .. tostring(argCount) .. " > "
      .. tostring(REMOTE_FIRE_MAX_ARGS) .. ")", 0)
  end
  local sizeEstimate = estimateSerializedBytes(argsIn, REMOTE_FIRE_MAX_BYTES + 1)
  if sizeEstimate > REMOTE_FIRE_MAX_BYTES then
    error("remote_fire: serialized args too large (~" .. tostring(sizeEstimate)
      .. "+ bytes > " .. tostring(REMOTE_FIRE_MAX_BYTES) .. ")", 0)
  end

  local methodFn = nil
  local okM, mf = pcall(function() return inst[methodName] end)
  if okM and isFunctionValue(mf) then methodFn = mf end
  if methodFn == nil then
    error("missing capability: " .. tostringSafe(cls) .. ":" .. methodName
      .. " (not a function on the instance)", 0)
  end

  local args = {}
  for i = 1, argCount do
    local okD, dv = pcall(deserializeValue, argsIn[i], 0)
    if not okD then
      error("remote_fire: arg[" .. tostring(i) .. "]: " .. tostringSafe(dv), 0)
    end
    args[i] = dv
  end

  local base = {
    fired = true,
    invoke = invoke,
    method = methodName,
    path = instancePath(inst),
    remotePath = instancePath(inst),
    name = instanceName(inst),
    class = cls,
    argsCount = argCount,
    sizeEstimate = sizeEstimate,
  }

  if not invoke then
    local packed = packResults(pcall(function() return inst:FireServer(unpackArgs(args, 1, argCount)) end))
    if packed[1] ~= true then
      error("remote_fire: FireServer failed: " .. tostringSafe(packed[2]), 0)
    end
    return base
  end

  -- InvokeServer: run on its own thread so a hung remote cannot hold this
  -- handler forever; wait up to timeoutMs (a yielding thread cannot be
  -- cancelled, so the timeout returns pending instead of killing it).
  local timeoutMs = numField(payload, "timeoutMs", REMOTE_FIRE_DEFAULT_TIMEOUT_MS)
  timeoutMs = math.floor(timeoutMs)
  if timeoutMs < 1 then timeoutMs = 1 end
  if timeoutMs > REMOTE_FIRE_MAX_TIMEOUT_MS then timeoutMs = REMOTE_FIRE_MAX_TIMEOUT_MS end
  local invokeDone = false
  local invokePacked = nil
  local started = spawnThread(function()
    invokePacked = packResults(pcall(function() return inst:InvokeServer(unpackArgs(args, 1, argCount)) end))
    invokeDone = true
  end)
  if not started then
    error("remote_fire: could not spawn invoke thread (no scheduler available)", 0)
  end
  local deadline = osClockMs() + timeoutMs
  while not invokeDone and osClockMs() < deadline do
    waitSeconds(0.01)
  end
  if not invokeDone then
    base.timedOut = true
    base.pending = true
    base.timeoutMs = timeoutMs
    base.note = "InvokeServer still yielding after timeoutMs; Luau cannot cancel the invoke thread, so the result was not collected"
    return base
  end
  if invokePacked[1] ~= true then
    error("remote_fire: InvokeServer failed: " .. tostringSafe(invokePacked[2]), 0)
  end
  local resultCount = invokePacked.n - 1
  local rawResult = nil
  if resultCount == 1 then
    rawResult = invokePacked[2]
  elseif resultCount > 1 then
    rawResult = {}
    for i = 1, resultCount do rawResult[i] = invokePacked[i + 1] end
  end
  if rawResult ~= nil then
    local okSer, ser = pcall(serializeValue, rawResult, 1, {})
    if okSer then
      base.result = ser
    else
      base.resultError = truncateString(tostringSafe(ser), 200)
    end
  end
  return base
end

-- Canonical alias: network_fire (path/remotePath/name) == remote_fire, but its
-- own error prefix: a network_fire failure must never be reported as
-- "remote_fire: ..." . Success payload is unchanged.
HANDLERS.network_fire = function(payload)
  local ok, res = pcall(HANDLERS.remote_fire, payload)
  if not ok then
    local msg = tostringSafe(res)
    msg = string.gsub(msg, "^remote_fire:%s*", "")
    error("network_fire: " .. msg, 0)
  end
  return res
end

-- Remote spy -----------------------------------------------------------

local REMOTE_SPY_CAP = 200

local function getRemoteSpy()
  if type(STATE.remoteSpy) ~= "table" then
    STATE.remoteSpy = { active = false, hooked = false, mode = nil, original = nil, events = {} }
  end
  setEnvKey(GENv, SPY_ENV_KEY, STATE.remoteSpy)
  return STATE.remoteSpy
end

local function recordRemoteCall(spy, selfInst, method, argsPack)
  if not spy.active then return end
  local isRemote = false
  local remoteName, remoteClass = tostringSafe(selfInst), typeofSafe(selfInst)
  if isInstanceValue(selfInst) then
    remoteName = instanceName(selfInst)
    remoteClass = instanceClass(selfInst)
    if remoteClass == "RemoteEvent" or remoteClass == "RemoteFunction"
      or remoteClass == "UnreliableRemoteEvent" then
      isRemote = true
    end
  end
  if not isRemote then return end
  if method ~= "FireServer" and method ~= "InvokeServer" then return end
  -- Optional spy filter (name/class/path substring) + methods allow-list,
  -- echoed by remote_spy_start / remote_events / remote_spy_poll.
  local spyFilter = spy.filter
  if type(spyFilter) == "string" and spyFilter ~= "" then
    local p = isInstanceValue(selfInst) and instancePath(selfInst) or nil
    if not (ciContains(remoteName, spyFilter) or ciContains(remoteClass, spyFilter)
      or (p ~= nil and ciContains(p, spyFilter))) then return end
  end
  local spyMethods = spy.methods
  if type(spyMethods) == "table" and #spyMethods > 0 then
    local allowed = false
    for mi = 1, #spyMethods do
      if spyMethods[mi] == method then allowed = true; break end
    end
    if not allowed then return end
  end
  -- Skip our own executor-thread calls when checkcaller can tell.
  local cc = resolveName("checkcaller")
  if isFunctionValue(cc) then
    local ok, mine = pcall(cc)
    if ok and mine == true then return end
  end
  local serArgs = {}
  for i = 1, argsPack.n do
    serArgs[i] = serializeValue(argsPack[i], 1, {})
  end
  if type(spy.events) ~= "table" then spy.events = {} end
  -- Canonical direction convention (client perspective, shared with
  -- src/multi/remoteSchema.ts / remoteShadow.ts directionForMethod):
  -- FireServer/InvokeServer are client -> server ("out"); OnClientEvent /
  -- FireClient / InvokeClient and local/unknown methods are "in".
  local direction = "in"
  if method == "FireServer" or method == "InvokeServer" then direction = "out" end
  table.insert(spy.events, {
    remote = remoteName,
    method = method,
    class = remoteClass,
    direction = direction,
    path = isInstanceValue(selfInst) and instancePath(selfInst) or nil,
    args = serArgs,
    when = osDateISO(),
  })
  while #spy.events > REMOTE_SPY_CAP do
    table.remove(spy.events, 1)
  end
end

local function makeSpyHook(spy, holder)
  local hook = function(selfInst, ...)
    if spy.active then
      local method = nil
      local gnc = resolveName("getnamecallmethod")
      if isFunctionValue(gnc) then
        local ok, m = pcall(gnc)
        if ok and type(m) == "string" then method = m end
      end
      if method ~= nil then
        recordRemoteCall(spy, selfInst, method, packResults(...))
      end
    end
    local orig = holder.value
    if isFunctionValue(orig) then
      return orig(selfInst, ...)
    end
    return nil
  end
  local wrap = resolveName("newcclosure")
  if isFunctionValue(wrap) then
    local ok, wrapped = pcall(wrap, hook)
    if ok and isFunctionValue(wrapped) then return wrapped end
  end
  return hook
end

HANDLERS.remote_spy_start = function(payload)
  payload = payloadTable(payload)
  local spy = getRemoteSpy()
  -- Capture (and echo) the optional capture filter/methods so every later
  -- status call reports the same settings the recording actually used.
  if type(payload.filter) == "string" and trimString(payload.filter) ~= "" then spy.filter = trimString(payload.filter) end
  if type(payload.methods) == "table" then
    local methods = {}
    for i = 1, #payload.methods do methods[i] = tostringSafe(payload.methods[i]) end
    spy.methods = methods
  end
  if spy.active then
    return { active = true, already = true, hooked = spy.hooked == true, mode = spy.mode, recorded = #spy.events, filter = spy.filter, methods = spy.methods }
  end
  if GAME == nil then
    error("missing capability: game (DataModel global not available)", 0)
  end
  if spy.hooked and isFunctionValue(spy.original) then
    spy.active = true
    return { active = true, alreadyHooked = true, hooked = true, mode = spy.mode, recorded = #spy.events, filter = spy.filter, methods = spy.methods }
  end

  local holder = { value = nil }
  local hookFn = makeSpyHook(spy, holder)

  local hmm = resolveName("hookmetamethod")
  if isFunctionValue(hmm) then
    local ok, orig = pcall(hmm, GAME, "__namecall", hookFn)
    if not ok then
      error("missing capability: hookmetamethod failed: " .. tostringSafe(orig), 0)
    end
    holder.value = orig
    spy.original = orig
    spy.mode = "hookmetamethod"
    spy.hooked = true
    spy.active = true
    LC.registerHook("namecall", "remote_spy_namecall")
    return { active = true, hooked = true, mode = spy.mode, recorded = #spy.events, filter = spy.filter, methods = spy.methods }
  end

  -- Fallback: hookfunction on a RemoteEvent's FireServer, if resolvable.
  local hf = resolveName("hookfunction")
  if isFunctionValue(hf) then
    local InstanceCtor = safeIndex(GENv, "Instance") or safeIndex(_G, "Instance")
    local dummy = nil
    if isFunctionValue(InstanceCtor) or typeofSafe(InstanceCtor) == "function" then
      local okNew, d = pcall(function() return InstanceCtor.new("RemoteEvent") end)
      if okNew then dummy = d end
    end
    local target = nil
    if dummy ~= nil then
      local okGet, t = pcall(function() return dummy.FireServer end)
      if okGet then target = t end
    end
    if isFunctionValue(target) then
      local okHook, orig = pcall(hf, target, hookFn)
      if okHook then
        holder.value = orig
        spy.original = orig
        spy.mode = "hookfunction"
        spy.hooked = true
        spy.active = true
        LC.registerHook("namecall", "remote_spy_namecall")
        if dummy ~= nil then pcall(function() dummy:Destroy() end) end
        return {
          active = true, hooked = true, mode = spy.mode, recorded = #spy.events,
          filter = spy.filter, methods = spy.methods,
          note = "hookfunction fallback: only the dummy RemoteEvent FireServer prototype was hooked",
        }
      end
    end
    error("unsupported: no hookmetamethod/hookfunction detected (hookfunction fallback could not hook FireServer)", 0)
  end

  error("unsupported: no hookmetamethod/hookfunction detected", 0)
end

HANDLERS.remote_spy_stop = function(payload)
  local spy = getRemoteSpy()
  spy.active = false
  -- A-C2/B6: restore the original via restorefunction only when that API is
  -- present in the live environment (resolveName runtime typeof check, same
  -- gate as flow_stop); otherwise the hook stays as a pass-through and the
  -- note must say so instead of claiming restoration.
  local restored = false
  local rf = resolveName("restorefunction")
  if spy.hooked == true and isFunctionValue(rf) and isFunctionValue(spy.original) then
    local ok = pcall(rf, spy.original)
    if ok then
      restored = true
      spy.hooked = false
      spy.original = nil
    end
  end
  if restored then LC.setHookActive("remote_spy_namecall", false) end
  return {
    active = false,
    hooked = spy.hooked == true,
    restored = restored,
    mode = spy.mode,
    recorded = #spy.events,
    filter = spy.filter,
    methods = spy.methods,
    note = restored
      and "recording stopped; original restored via restorefunction"
      or "recording stopped; any installed __namecall hook remains as a pass-through (restorefunction unavailable or failed)",
  }
end

HANDLERS.remote_events = function(payload)
  payload = payloadTable(payload)
  local spy = getRemoteSpy()
  local limit = numField(payload, "limit", 100000)
  if limit < 0 then error("invalid_argument: limit must be >= 0 (got " .. tostring(limit) .. ")", 0) end
  local events = spy.events or {}
  local startIdx = 1
  if #events > limit then startIdx = #events - limit + 1 end
  local slice = {}
  for i = startIdx, #events do
    table.insert(slice, events[i])
  end
  local cleared = false
  if payload.clear == true then
    spy.events = {}
    setEnvKey(GENv, SPY_ENV_KEY, spy)
    cleared = true
  end
  -- Same hook/active/filter state as remote_spy_start and remote_spy_poll:
  -- one session can never report hooked in one call and "no hooks" in the next.
  return {
    events = slice, count = #slice, cleared = cleared,
    active = spy.active == true,
    hooked = spy.hooked == true,
    mode = spy.mode,
    filter = spy.filter,
    methods = spy.methods,
  }
end

----------------------------------------------------------------------
-- Shadow jobs: hook-free additive listeners for incoming traffic.
--
-- Contract: +
--   * shadow_start   attaches one EXTRA OnClientEvent:Connect handler per
--                    RemoteEvent / (optionally) UnreliableRemoteEvent. An
--                    RBXScriptSignal is a multi-subscriber fan-out: an extra
--                    connection never replaces, wraps or consumes the game's
--                    own handlers. Nothing is hooked or reassigned here.
--   * shadow_stop    Disconnects every shadow tap (idempotent); buffers stay
--                    readable until shadow_events(clearAfterRead=true).
--   * shadow_events  Pages STATE.shadowBuffer by the seq cursor (seq > sinceSeq)
--                    - never by offset over a live ring.
--   * bindable_listen inventories BindableEvent / BindableFunction and taps
--                    client-side BindableEvent.Event with the same entry shape
--                    (remoteClass = "BindableEvent"). BindableFunction.OnInvoke
--                    and RemoteFunction.OnClientInvoke are single write-only
--                    callback properties: INVENTORY ONLY - they are never
--                    assigned here (that would replace the game handler;
--                    capture needs getcallbackvalue / a hook: gated, excluded).
-- Every callback is pcall-isolated, read-only, never yields, never fires, and
-- checks STATE.active at entry: after a reload takeover or shutdown the old
-- STATE is inactive, so a stale callback disconnects ITSELF and returns
-- without recording (game handlers are never touched).
----------------------------------------------------------------------

-- Caps (mirror section 1.3 + src/multi/remoteShadow.ts
-- DEFAULT_MAX_ARG_BYTES = 16 * 1024).
local SHADOW_MAX_REMOTES_DEFAULT = 500
local SHADOW_MAX_REMOTES_CAP = 500
local SHADOW_BUFFER_CAP = 50000
local SHADOW_ARGS_BYTE_CAP = 16384
local SHADOW_EVENTS_LIMIT_DEFAULT = 200
local SHADOW_EVENTS_LIMIT_CAP = 200000
local BINDABLE_INVENTORY_CAP = 500
local SHADOW_SCAN_NODE_CAP = 20000

local function shadowEnsureState()
  if type(STATE.shadowConnections) ~= "table" then STATE.shadowConnections = {} end
  if type(STATE.bindableConnections) ~= "table" then STATE.bindableConnections = {} end
  if type(STATE.shadowBuffer) ~= "table" then STATE.shadowBuffer = {} end
  STATE.shadowSeq = tonumber(STATE.shadowSeq) or 0
  STATE.shadowDropped = tonumber(STATE.shadowDropped) or 0
  if STATE.shadowActive == nil then STATE.shadowActive = false end
  if STATE.bindableActive == nil then STATE.bindableActive = false end
end

local function shadowClampInt(value, default, minValue, maxValue)
  local n = tonumber(value) or default
  if n ~= n then n = default end -- NaN guard
  n = math.floor(n)
  if n < minValue then n = minValue end
  if n > maxValue then n = maxValue end
  return n
end

local function shadowMapCount(map)
  local n = 0
  if type(map) ~= "table" then return 0 end
  for _k in pairs(map) do n = n + 1 end
  return n
end

-- Cheap serialized-size estimate (bytes) over serializer output: strings get
-- their length + JSON quotes, numbers/booleans count as 8, tables sum keys and
-- values. No HttpService call inside an event callback.
local function shadowEstimateSize(ser)
  local tv = type(ser)
  if tv == "string" then return #ser + 2 end
  if tv == "number" or tv == "boolean" then return 8 end
  if tv ~= "table" then return 0 end
  local total = 2
  for k, val in pairs(ser) do
    if type(k) == "string" then
      total = total + #k + 3
    else
      total = total + 6
    end
    total = total + shadowEstimateSize(val)
  end
  return total
end

-- Serialize one event's argument tuple with the existing serializer (depth 4,
-- strings 2000, cycle-safe), capped at SHADOW_ARGS_BYTE_CAP serialized bytes.
-- Over budget -> remaining args are dropped and truncated = true.
local function shadowSerializeArgs(argsPack)
  local serArgs = {}
  local truncated = false
  local truncReason = nil
  local budgetLeft = SHADOW_ARGS_BYTE_CAP
  local count = 0
  if type(argsPack) == "table" then
    count = tonumber(argsPack.n) or 0
  end
  -- Nested serializer caps (depth/key caps inside ONE arg) only mark the inner
  -- table truncated. Scan each serialized arg so the event-level flag can
 -- never be false while its args carry truncated:true .
  local function findNestedTruncation(v2, d2, seen2)
    if type(v2) ~= "table" or d2 > 8 or seen2[v2] then return nil end
    seen2[v2] = true
    if v2.truncated == true then
      return type(v2.reason) == "string" and v2.reason or "nested value truncated"
    end
    for _, val2 in pairs(v2) do
      local r2 = findNestedTruncation(val2, d2 + 1, seen2)
      if r2 ~= nil then return r2 end
    end
    return nil
  end
  for i = 1, count do
    local okSer, sv = pcall(serializeValue, argsPack[i], 1, {})
    if not okSer then
      sv = { __type = "error", value = truncateString(tostringSafe(sv), SERIALIZE_STRING_LIMIT) }
      truncated = true
      if truncReason == nil then truncReason = "arg " .. tostring(i) .. " serialization failed" end
    end
    local okSize, size = pcall(shadowEstimateSize, sv)
    if not okSize or type(size) ~= "number" then size = 0 end
    if size > budgetLeft and #serArgs > 0 then
      truncated = true
      if truncReason == nil then truncReason = "args byte budget exceeded" end
      break
    end
    if size > budgetLeft then
      truncated = true
      if truncReason == nil then truncReason = "args byte budget exceeded" end
    end
    budgetLeft = budgetLeft - size
    table.insert(serArgs, sv)
    if type(sv) == "table" then
      if sv.truncated == true then
        truncated = true
        if truncReason == nil then truncReason = type(sv.reason) == "string" and sv.reason or "arg truncated" end
      else
        local nested = findNestedTruncation(sv, 0, {})
        if nested ~= nil then
          truncated = true
          if truncReason == nil then truncReason = "nested: " .. nested end
        end
      end
    end
  end
  return serArgs, truncated, truncReason
end

-- Buffer one captured event. Entry shape is the RemoteShadowStore input
-- (src/multi/remoteShadow.ts StoredEvent): {remotePath, remoteClass,
-- direction:"in", args, gameTime, truncated} plus the loader-only `seq` cursor
-- (the store ignores unknown fields; clientKey is added server-side).
local function shadowPushEntry(remotePath, remoteClass, argsPack)
  if STATE.active == false then return false end
  shadowEnsureState()
  local okArgs, serArgs, truncated, truncReason = pcall(shadowSerializeArgs, argsPack)
  if not okArgs then
    serArgs = {}
    truncated = true
    truncReason = "arg serialization failed"
  end
  local okClock, clock = pcall(function() return os.clock() end)
  if not okClock or type(clock) ~= "number" then clock = 0 end
  STATE.shadowSeq = STATE.shadowSeq + 1
  -- Canonical direction convention (client perspective, shared with
  -- src/multi/remoteShadow.ts directionForMethod): OnClientEvent deliveries
  -- (this tap) and BindableEvent/local events are "in"; client-initiated
  -- FireServer/InvokeServer calls are "out" (recorded by the spy path).
  local direction = "in"
  local entry = {
    seq = STATE.shadowSeq,
    remotePath = remotePath,
    remoteClass = remoteClass,
    direction = direction,
    args = serArgs,
    gameTime = clock,
    truncated = truncated == true,
  }
  if truncated == true and truncReason ~= nil then entry.truncatedReason = truncReason end
  local buf = STATE.shadowBuffer
  table.insert(buf, entry)
  -- Ring cap: drop-oldest, counted so lost events are never silent.
  while #buf > SHADOW_BUFFER_CAP do
    table.remove(buf, 1)
    STATE.shadowDropped = STATE.shadowDropped + 1
  end
  return true
end

-- Disconnect + clear a path->connection map; returns how many were disconnected.
local function shadowDisconnectMap(connectionsMap)
  local n = 0
  if type(connectionsMap) ~= "table" then return 0 end
  for path, conn in pairs(connectionsMap) do
    if conn ~= nil then
      pcall(function() conn:Disconnect() end)
      n = n + 1
    end
    connectionsMap[path] = nil
  end
  return n
end

-- Attach one additive OnClientEvent tap to a RemoteEvent / UnreliableRemoteEvent.
-- Re-running is idempotent: a path already in STATE.shadowConnections is skipped.
local function shadowAttachRemote(inst, className)
  shadowEnsureState()
  if STATE.active == false then return false end
  local path = instancePath(inst)
  if type(path) ~= "string" or path == "" then return false end
  if STATE.shadowConnections[path] ~= nil then return false end
  local handler = function(...)
    -- Takeover/shutdown guard: the chunk that owns this STATE was deactivated.
    -- Disconnect ourselves and stop recording; game handlers are untouched.
    if STATE.active == false then
      local mine = STATE.shadowConnections[path]
      if mine ~= nil then
        pcall(function() mine:Disconnect() end)
        STATE.shadowConnections[path] = nil
      end
      return
    end
    -- Read-only: serialize into fresh tables inside pcall, never yield/fire.
    local argsPack = packResults(...)
    pcall(function()
      shadowPushEntry(path, className, argsPack)
    end)
  end
  local ok, conn = pcall(function() return inst.OnClientEvent:Connect(handler) end)
  if ok and conn ~= nil then
    STATE.shadowConnections[path] = conn
    return true
  end
  return false
end

-- Attach one additive Event tap to a BindableEvent (client-fired events only;
-- server-side BindableEvent:Fire() never crosses the boundary).
local function bindableAttachEvent(inst)
  shadowEnsureState()
  if STATE.active == false then return false end
  local path = instancePath(inst)
  if type(path) ~= "string" or path == "" then return false end
  if STATE.bindableConnections[path] ~= nil then return false end
  local handler = function(...)
    if STATE.active == false then
      local mine = STATE.bindableConnections[path]
      if mine ~= nil then
        pcall(function() mine:Disconnect() end)
        STATE.bindableConnections[path] = nil
      end
      return
    end
    local argsPack = packResults(...)
    pcall(function()
      shadowPushEntry(path, "BindableEvent", argsPack)
    end)
  end
  local ok, conn = pcall(function() return inst.Event:Connect(handler) end)
  if ok and conn ~= nil then
    STATE.bindableConnections[path] = conn
    return true
  end
  return false
end

-- Bounded descendant snapshot (pcall per root: streaming can destroy instances
-- mid-walk). Returns the collected instances.
local function shadowCollectDescendants(root, maxNodes)
  local out = {}
  if root == nil then return out, false, 0 end
  local ok, descs = pcall(function() return root:GetDescendants() end)
  if not ok or type(descs) ~= "table" then return out, false, 0 end
  for i = 1, #descs do
    if #out >= maxNodes then break end
    out[#out + 1] = descs[i]
  end
  -- B4: surface the node cap honestly (callers ignored extra returns before).
  return out, #descs > maxNodes, #descs
end

-- Stop every shadow + bindable tap (shutdown / reload cleanup helper).
local function shadowStopAll()
  shadowEnsureState()
  local n = shadowDisconnectMap(STATE.shadowConnections)
  n = n + shadowDisconnectMap(STATE.bindableConnections)
  STATE.shadowActive = false
  STATE.bindableActive = false
  return n
end

HANDLERS.shadow_start = function(payload)
  payload = payloadTable(payload)
  shadowEnsureState()
  if GAME == nil then
    error("missing capability: game (DataModel global not available)", 0)
  end
  if STATE.active == false then
    error("loader inactive: shadow_start refused after shutdown/reload takeover", 0)
  end
  local maxRemotes = shadowClampInt(payload.maxRemotes, SHADOW_MAX_REMOTES_DEFAULT, 1, SHADOW_MAX_REMOTES_CAP)
  local includeUnreliable = true
  if payload.includeUnreliable == false then includeUnreliable = false end

  local descs, scanTruncated, totalDescendants = shadowCollectDescendants(GAME, SHADOW_SCAN_NODE_CAP)
  local attached, skipped, totalRemotes = 0, 0, 0
  for i = 1, #descs do
    local inst = descs[i]
    local cl = instanceClass(inst)
    local isRemote = cl == "RemoteEvent" or (cl == "UnreliableRemoteEvent" and includeUnreliable)
    if isRemote then
      totalRemotes = totalRemotes + 1
      if attached >= maxRemotes then
        skipped = skipped + 1
      elseif shadowAttachRemote(inst, cl) then
        attached = attached + 1
      else
        skipped = skipped + 1
      end
    end
  end
  if attached > 0 then STATE.shadowActive = true end
  return {
    active = STATE.shadowActive == true,
    attached = attached,
    skipped = skipped,
    totalRemotes = totalRemotes,
    connections = shadowMapCount(STATE.shadowConnections),
    maxRemotes = maxRemotes,
    includeUnreliable = includeUnreliable,
    bufferCap = SHADOW_BUFFER_CAP,
    buffered = #STATE.shadowBuffer,
    scanned = #descs,
    scanCap = SHADOW_SCAN_NODE_CAP,
    scanTruncated = scanTruncated == true,
    totalDescendants = totalDescendants,
    note = "additive OnClientEvent taps only (no hook); QueueDrainCaveat: connecting early can drain a queued message before a later game handler; UnreliableRemoteEvent is a lossy subset; use shadow_events to page by seq"
      .. (scanTruncated == true and "; scan capped at " .. tostring(SHADOW_SCAN_NODE_CAP) .. " descendants (prefix only, remotes beyond the cap are not tapped)" or ""),
  }
end

HANDLERS.shadow_stop = function(payload)
  shadowEnsureState()
  local disconnected = shadowDisconnectMap(STATE.shadowConnections)
  STATE.shadowActive = false
  return {
    disconnected = disconnected,
    active = false,
    connections = shadowMapCount(STATE.shadowConnections),
    recorded = #STATE.shadowBuffer,
    note = "connections disconnected; buffers retained until clearAfterRead",
  }
end

HANDLERS.shadow_events = function(payload)
  payload = payloadTable(payload)
  shadowEnsureState()
  local limit = shadowClampInt(payload.limit, SHADOW_EVENTS_LIMIT_DEFAULT, 1, SHADOW_EVENTS_LIMIT_CAP)
  local sinceSeq = numField(payload, "sinceSeq", 0)
  local clearAfterRead = payload.clearAfterRead == true

  local buf = STATE.shadowBuffer
  local picked = {}
  local lastSeq = sinceSeq
  local hasMore = false
  for i = 1, #buf do
    local e = buf[i]
    if type(e) == "table" then
      local s = tonumber(e.seq) or 0
      if s > sinceSeq then
        if #picked >= limit then
          hasMore = true
          break
        end
        picked[#picked + 1] = e
        lastSeq = s
      end
    end
  end

  local cleared = 0
  if clearAfterRead and lastSeq > sinceSeq then
    local kept = {}
    for i = 1, #buf do
      local e = buf[i]
      local s = 0
      if type(e) == "table" then s = tonumber(e.seq) or 0 end
      if s > lastSeq then
        kept[#kept + 1] = e
      else
        cleared = cleared + 1
      end
    end
    STATE.shadowBuffer = kept
  end

  return {
    events = picked,
    count = #picked,
    sinceSeq = sinceSeq,
    nextSince = lastSeq,
    hasMore = hasMore,
    totalBuffered = #STATE.shadowBuffer,
    seq = STATE.shadowSeq,
    dropped = STATE.shadowDropped,
    active = STATE.shadowActive == true,
    connections = shadowMapCount(STATE.shadowConnections),
    cleared = cleared,
  }
end

HANDLERS.bindable_listen = function(payload)
  payload = payloadTable(payload)
  shadowEnsureState()
  local action = strField(payload, "action", "events")
  if action ~= "start" and action ~= "stop" and action ~= "events" then
    error('invalid payload field: action (expected "start", "stop" or "events")', 0)
  end
  local note = "BindableEvent.Event taps are additive (client-fired events only). BindableFunction.OnInvoke and RemoteFunction.OnClientInvoke are single write-only callback properties: inventory only, takeover NOT implemented (replacing them would break the game; needs getcallbackvalue or a hook: gated)."
  local maxBindables = shadowClampInt(payload.maxBindables, BINDABLE_INVENTORY_CAP, 1, BINDABLE_INVENTORY_CAP)

  if action == "stop" then
    local disconnected = shadowDisconnectMap(STATE.bindableConnections)
    STATE.bindableActive = false
    return {
      action = "stop",
      active = false,
      disconnected = disconnected,
      connected = shadowMapCount(STATE.bindableConnections),
      recorded = #STATE.shadowBuffer,
      note = note,
    }
  end

  local descs, scanTruncated, totalDescendants = shadowCollectDescendants(GAME, SHADOW_SCAN_NODE_CAP)
  local inventory = {}
  local bindableEvents = {}
  local bindableFnCount = 0
  local totalBindables = 0
  for i = 1, #descs do
    local inst = descs[i]
    local cl = instanceClass(inst)
    if cl == "BindableEvent" or cl == "BindableFunction" then
      totalBindables = totalBindables + 1
      if cl == "BindableEvent" then
        bindableEvents[#bindableEvents + 1] = inst
      else
        bindableFnCount = bindableFnCount + 1
      end
      if #inventory < maxBindables then
        inventory[#inventory + 1] = {
          name = instanceName(inst),
          class = cl,
          path = instancePath(inst),
          canListen = cl == "BindableEvent",
        }
      end
    end
  end

  if action == "start" then
    if STATE.active == false then
      error("loader inactive: bindable_listen start refused after shutdown/reload takeover", 0)
    end
    local attached, skipped = 0, 0
    for i = 1, #bindableEvents do
      if attached >= maxBindables then
        skipped = skipped + 1
      elseif bindableAttachEvent(bindableEvents[i]) then
        attached = attached + 1
      else
        skipped = skipped + 1
      end
    end
    if attached > 0 then STATE.bindableActive = true end
    return {
      action = "start",
      active = STATE.bindableActive == true,
      attached = attached,
      skipped = skipped,
      connected = shadowMapCount(STATE.bindableConnections),
      inventory = inventory,
      inventoryTotal = totalBindables,
      inventoryTruncated = totalBindables > #inventory,
      bindableEvents = #bindableEvents,
      bindableFunctions = bindableFnCount,
      buffered = #STATE.shadowBuffer,
      scanCap = SHADOW_SCAN_NODE_CAP,
      scanTruncated = scanTruncated == true,
      totalDescendants = totalDescendants,
      note = note,
    }
  end

  -- action == "events": buffered BindableEvent entries with seq > sinceSeq,
  -- newest `limit` entries (same newest-slice semantics as remote_events).
  local limit = shadowClampInt(payload.limit, SHADOW_EVENTS_LIMIT_DEFAULT, 1, SHADOW_EVENTS_LIMIT_CAP)
  local sinceSeq = numField(payload, "sinceSeq", 0)
  local picked = {}
  local buf = STATE.shadowBuffer
  for i = 1, #buf do
    local e = buf[i]
    if type(e) == "table" and e.remoteClass == "BindableEvent" then
      local s = tonumber(e.seq) or 0
      if s > sinceSeq then
        picked[#picked + 1] = e
        if #picked > limit then table.remove(picked, 1) end
      end
    end
  end
  local nextSince = sinceSeq
  if #picked > 0 then nextSince = tonumber(picked[#picked].seq) or sinceSeq end
  return {
    action = "events",
    active = STATE.bindableActive == true,
    events = picked,
    count = #picked,
    nextSince = nextSince,
    totalBuffered = #STATE.shadowBuffer,
    seq = STATE.shadowSeq,
    dropped = STATE.shadowDropped,
    connected = shadowMapCount(STATE.bindableConnections),
    inventory = inventory,
    inventoryTotal = totalBindables,
    inventoryTruncated = totalBindables > #inventory,
    scanCap = SHADOW_SCAN_NODE_CAP,
    scanTruncated = scanTruncated == true,
    totalDescendants = totalDescendants,
    note = note,
  }
end

-- Scripts --------------------------------------------------------------

HANDLERS.script_list = function(payload)
  payload = payloadTable(payload)
  local limit = numField(payload, "limit", 100000)
  if limit < 0 then error("invalid_argument: limit must be >= 0 (got " .. tostring(limit) .. ")", 0) end
  limit = math.floor(limit)
  -- Deterministic (path, name) order + offset paging (wish 4): page N+1
  -- continues exactly where page N stopped; the filter runs before paging.
  local offset = pagingOffset(payload)
  local needle = nil
  if type(payload.filter) == "string" and trimString(payload.filter) ~= "" then needle = trimString(payload.filter) end
  local insts = collectScriptInstances()
  -- Filters (all optional, composable): root scopes to one subtree, class /
  -- className pins the script class, exclude drops name/path/class matches,
  -- gameOnly drops Players character clones (and CoreGui) so duplicated
  -- character scripts do not masquerade as distinct game scripts.
  local rootArg = payload.root
  if rootArg == nil or rootArg == "" then rootArg = payload.rootPath end
  local rootPath = nil
  if type(rootArg) == "string" and trimString(rootArg) ~= "" then
    local okR, rootInst = pcall(resolveInstancePath, rootArg)
    if not okR or not isInstanceValue(rootInst) then
      error("script_list root not found: " .. tostringSafe(rootArg), 0)
    end
    rootPath = instancePath(rootInst)
  end
  local classFilter = payload.class
  if classFilter == nil then classFilter = payload.className end
  local gameOnly = payload.gameOnly == true
  local excludes = {}
  if type(payload.exclude) == "string" then
    excludes = { payload.exclude }
  elseif type(payload.exclude) == "table" then
    excludes = payload.exclude
  end
  local out, filteredTotal, kept = {}, 0, {}
  for i = 1, #insts do
    local e = scriptEntry(insts[i])
    local keep = true
    if rootPath ~= nil and e.path ~= rootPath and string.sub(e.path, 1, #rootPath + 1) ~= rootPath .. "." then
      keep = false
    end
    if keep and classFilter ~= nil and tostringSafe(classFilter) ~= "" and e.class ~= tostringSafe(classFilter) then
      keep = false
    end
    if keep and gameOnly and LC.isCharacterPath(e.path) then keep = false end
    if keep and gameOnly and string.sub(e.path, 1, 13) == "game.CoreGui." then keep = false end
    if keep then
      for j = 1, #excludes do
        local ex = tostringSafe(excludes[j])
        if ex ~= "" and (ciContains(e.name, ex) or ciContains(e.path, ex) or e.class == ex) then
          keep = false
          break
        end
      end
    end
    if keep and needle ~= nil
      and not (ciContains(e.name, needle) or ciContains(e.path, needle) or ciContains(e.class, needle)) then
      keep = false
    end
    if keep then
      filteredTotal = filteredTotal + 1
      table.insert(kept, e)
    end
  end
  sortedByPathThenName(kept)
  local last = offset + limit
  if last > filteredTotal then last = filteredTotal end
  for i = offset + 1, last do table.insert(out, kept[i]) end
  -- Unknown tools-side projection fields are never silently dropped: the
  -- loader names what it ignored (it only knows name/class/path).
  local unknownFields = {}
  if type(payload.fields) == "table" then
    local known = { name = true, class = true, path = true }
    for fi = 1, #payload.fields do
      local fname = tostringSafe(payload.fields[fi])
      if not known[fname] then unknownFields[#unknownFields + 1] = fname end
    end
  end
  local caveats = nil
  if #unknownFields > 0 then
    caveats = { "unknown field(s) ignored: " .. table.concat(unknownFields, ", ") .. " (known: name, class, path)" }
  end
  local result = { scripts = out, total = filteredTotal, totalCount = filteredTotal, truncated = filteredTotal > #out, scanned = #insts, filter = needle, caveats = caveats }
  return attachPaging(result, offset, #out, filteredTotal)
end

HANDLERS.script_search = function(payload)
  local query = strField(payload, "query", "")
  local limit = numField(payload, "limit", 100000)
  if limit < 0 then error("invalid_argument: limit must be >= 0 (got " .. tostring(limit) .. ")", 0) end
  local insts = collectScriptInstances()
  local out = {}
  local total = 0
  for i = 1, #insts do
    local e = scriptEntry(insts[i])
    if query == "" or ciContains(e.name, query) or ciContains(e.path, query) then
      total = total + 1
      if #out < limit then
        table.insert(out, e)
      end
    end
  end
  return { scripts = out, total = total, truncated = total > #out }
end

-- registry_find: scan getreg/debug.getregistry for tables holding ALL
-- requested keys (e.g. {"FireServer","BindEvents"} finds the game Network
-- library). Read-only descriptors: key lists only, values never called.
HANDLERS.registry_find = function(payload)
  payload = payloadTable(payload)
  local wanted = payload.keys
  if type(wanted) ~= "table" or #wanted == 0 then
    error("missing payload field: keys (non-empty array of strings expected)", 0)
  end
  local regFn = resolveName("getreg") or (type(debug) == "table" and debug.getregistry or nil)
  if not isFunctionValue(regFn) then
    error("missing capability: getreg/debug.getregistry", 0)
  end
  local limit = numField(payload, "limit", 20)
  limit = math.floor(limit)
  if limit < 1 then limit = 1 end
  if limit > 100 then limit = 100 end
  local okReg, reg = pcall(regFn)
  if not okReg or type(reg) ~= "table" then
    error("getreg failed: " .. tostringSafe(reg), 0)
  end
  local out = {}
  local total = 0
  for idx, entry in pairs(reg) do
    if type(entry) == "table" then
      local hasAll = true
      for i = 1, #wanted do
        if rawget(entry, wanted[i]) == nil then
          hasAll = false
          break
        end
      end
      if hasAll then
        total = total + 1
        if #out < limit then
          local keys = {}
          for k in pairs(entry) do
            if type(k) == "string" then keys[#keys + 1] = k end
            if #keys >= 40 then break end
          end
          table.sort(keys)
          table.insert(out, { index = tostring(idx), keys = keys })
        end
      end
    end
  end
  return { matches = out, total = total, truncated = total > #out }
end

HANDLERS.script_decompile = function(payload)
  -- Capability check first: need decompile and/or getscriptbytecode.
  local decompileFn = resolveName("decompile")
  local bytecodeFn = resolveName("getscriptbytecode")
  local hasDecompile = isFunctionValue(decompileFn)
  local hasBytecode = isFunctionValue(bytecodeFn)
  if not hasDecompile and not hasBytecode then
    error("missing capability: decompile, getscriptbytecode", 0)
  end
  local target = payload.target
  if target == nil then target = payload.name end
  if target == nil then target = payload.path end
  -- Closure mode: functionHandle (or an fn_* handle) resolves through the
  -- loader function-handle store instead of a script instance path.
  local fnHandle = payload.functionHandle
  if fnHandle == nil and type(payload.handle) == "string" and string.sub(payload.handle, 1, 3) == "fn_" then
    fnHandle = payload.handle
  end
  if target == nil and fnHandle == nil then
    error("missing payload field: target (script name or path expected, or functionHandle)", 0)
  end
  local limit = numField(payload, "limit", 8000)
  limit = math.floor(limit)
  if limit > 200000 then limit = 200000 end
  -- dispatchJob() serializes the handler return through serializeValue(),
  -- which caps every string at SERIALIZE_STRING_LIMIT (20000000). Slice at most
  -- that many chars per response so a chunk is never silently cut in transit;
  -- callers page the full source with offset/nextOffset.
  if limit > SERIALIZE_STRING_LIMIT then limit = SERIALIZE_STRING_LIMIT end
  if limit < 1 then limit = 1 end
  local offset = numField(payload, "offset", 0)
  offset = math.floor(offset)
  if offset < 0 then offset = 0 end

  -- Handler-body helper (not a top-level local: Luau register cap).
  local function chunkOf(src)
    local total = #src
    local slice = ""
    if offset < total then
      slice = string.sub(src, offset + 1, offset + limit)
    end
    local nextOffset = offset + #slice
    return slice, total, nextOffset, nextOffset < total
  end

  -- Closure mode: decompile the resolved closure itself. Same paging as the
  -- instance path; a failure is a typed error, never another script's source.
  if fnHandle ~= nil then
    if not hasDecompile then
      error("missing capability: decompile (required for functionHandle "
        .. tostringSafe(fnHandle) .. ")", 0)
    end
    local fn = LC.resolveFunction(payload)
    local okFn, srcFn = pcall(decompileFn, fn)
    -- Inline error-text check: looksLikeErrorText is defined below for the
    -- instance path and is not yet in scope here.
    local fnBad = type(srcFn) ~= "string"
    if not fnBad then
      local lowFn = string.lower(trimString(srcFn))
      fnBad = trimString(srcFn) == ""
        or string.sub(lowFn, 1, 7) == "-- error"
        or string.sub(lowFn, 1, 6) == "error:"
        or string.find(lowFn, "failed to decompile", 1, true) ~= nil
    end
    if not okFn or fnBad then
      error("decompile failed for functionHandle " .. tostringSafe(fnHandle)
        .. ": " .. tostringSafe(srcFn), 0)
    end
    if trimString(srcFn) == "" then
      error("empty decompile result for functionHandle " .. tostringSafe(fnHandle)
        .. " (closure may be a stub or have no source)", 0)
    end
    local fnSlice, fnTotal, fnNext, fnMore = chunkOf(srcFn)
    return {
      ok = true,
      functionHandle = fnHandle,
      mode = "decompile_function",
      source = fnSlice,
      truncated = fnMore,
      byteLength = fnTotal,
      totalLength = fnTotal,
      offset = offset,
      nextOffset = fnNext,
    }
  end

  local insts = collectScriptInstances()
  local found = nil
  if type(target) == "number" then
    found = insts[target]
  elseif type(target) == "string" then
    -- Direct resolution first: an exact instance path must resolve to THAT
    -- instance or fail honestly. The name/substring fallbacks below must
    -- never silently substitute a different script (e.g. a requested server
    -- Script "...PizzaTool" must not return "...PizzaToolLocal" source).
    local okDirect, directInst = pcall(resolveInstancePath, target)
    if okDirect and isInstanceValue(directInst) then
      local dcls = instanceClass(directInst)
      if dcls == "Script" then
        error("script not found on the client: " .. target
          .. " is a server Script; its source is not visible to the client", 0)
      end
      if isScriptClass(dcls) then found = directInst end
    end
    if found == nil then
      for idx = 1, #insts do
        if instancePath(insts[idx]) == target then found = insts[idx]; break end
      end
    end
    if found == nil then
      for idx2 = 1, #insts do
        if instanceName(insts[idx2]) == target then found = insts[idx2]; break end
      end
    end
    if found == nil then
      -- Substring pass with a segment-boundary guard: the match must end at
      -- a word boundary so "...PizzaTool" cannot match "...PizzaToolLocal".
      local lowerTarget = string.lower(target)
      for idx3 = 1, #insts do
        local e = scriptEntry(insts[idx3])
        local matched = false
        local haystacks = { string.lower(e.name), string.lower(e.path) }
        for h = 1, #haystacks do
          local pos = string.find(haystacks[h], lowerTarget, 1, true)
          if pos ~= nil then
            local after = string.sub(haystacks[h], pos + #lowerTarget, pos + #lowerTarget)
            if after == "" or string.match(after, "[%w_]") == nil then
              matched = true
              break
            end
          end
        end
        if matched then found = insts[idx3]; break end
      end
    end
  end
  if found == nil then
    error("script not found: " .. tostringSafe(target), 0)
  end
  local entry = scriptEntry(found)

  -- Decompile guard: some executors report failure as a returned error
  -- STRING (pcall ok, source = "failed to decompile ..."). Such text must
  -- never be handed back as source. On failure the result is ok=false with
  -- an errorCategory plus a bytecode/constants fallback, never error-as-source.
  local function constantsFallback()
    local closureFn = resolveName("getscriptclosure")
    local getConstsFn = resolveName("debug.getconstants")
    if getConstsFn == nil and type(debug) == "table" then getConstsFn = debug.getconstants end
    if not isFunctionValue(closureFn) or not isFunctionValue(getConstsFn) then return nil end
    local okCl, closure = pcall(closureFn, found)
    if not okCl or not isFunctionValue(closure) then return nil end
    local okK, consts = pcall(getConstsFn, closure)
    if not okK or type(consts) ~= "table" then return nil end
    local outC = {}
    for ci = 1, math.min(#consts, 100) do
      local cv = consts[ci]
      if type(cv) == "string" or type(cv) == "number" or type(cv) == "boolean" then
        outC[#outC + 1] = cv
      end
    end
    return outC
  end
  local function looksLikeErrorText(s)
    if type(s) ~= "string" then return true end
    local t = string.lower(trimString(s))
    if t == "" then return true end
    if string.sub(t, 1, 7) == "-- error" then return true end
    if string.sub(t, 1, 6) == "error:" then return true end
    if string.find(t, "failed to decompile", 1, true) ~= nil then return true end
    -- Frost reports decompile failure as a COMMENT, e.g.
    -- "-- decompile failed (HTTP 400): bad request: control-flow structuring failed".
    -- Only the FIRST line is inspected, and only decompile/HTTP-failure
    -- markers, so a legitimate script comment later in real source is safe.
    local firstLine = string.match(t, "^[^\n]*") or t
    if string.sub(firstLine, 1, 2) == "--" then
      local hasDecompile = string.find(firstLine, "decompile", 1, true) ~= nil
      local hasFail = string.find(firstLine, "fail", 1, true) ~= nil
        or string.find(firstLine, "http 4", 1, true) ~= nil
        or string.find(firstLine, "http 5", 1, true) ~= nil
      if hasDecompile and hasFail then return true end
    end
    return false
  end

  local decompileErr = nil
  local decompileCategory = nil
  if hasDecompile then
    local ok, src = pcall(decompileFn, found)
    if ok and type(src) == "string" and not looksLikeErrorText(src) then
      if trimString(src) == "" then
        error("empty decompile result for " .. tostringSafe(entry.path)
          .. " (script may be a shell/clone with no source)", 0)
      end
      local slice, total, nextOff, more = chunkOf(src)
      return {
        ok = true,
        name = entry.name, class = entry.class, path = entry.path,
        mode = "decompile",
        source = slice,
        truncated = more,
        byteLength = total,
        totalLength = total,
        offset = offset,
        nextOffset = nextOff,
      }
    end
    if ok and type(src) == "string" and trimString(src) == "" then
      decompileCategory = "empty_source"
    else
      decompileCategory = "decompile_failed"
    end
    decompileErr = tostringSafe(src)
  end

  if hasBytecode then
    local ok, bc = pcall(bytecodeFn, found)
    if ok and type(bc) == "string" then
      local slice, total, nextOff, more = chunkOf(bc)
      return {
        ok = false, errorCategory = decompileCategory or "decompile_failed",
        name = entry.name, class = entry.class, path = entry.path,
        mode = "bytecode", fallback = true,
        note = "decompile unavailable or failed (" .. tostringSafe(decompileErr)
          .. "); returning raw bytecode from getscriptbytecode",
        source = slice,
        truncated = more,
        byteLength = total,
        totalLength = total,
        offset = offset,
        nextOffset = nextOff,
        constants = constantsFallback(),
      }
    end
    if hasDecompile then
      local consts = constantsFallback()
      return {
        ok = false, errorCategory = "decompile_failed",
        error = "decompile failed: " .. tostringSafe(decompileErr)
          .. "; and getscriptbytecode failed: " .. tostringSafe(bc),
        name = entry.name, class = entry.class, path = entry.path,
        mode = "fallback", fallback = true,
        constants = consts,
        fallbackInfo = { bytecodeError = truncateString(tostringSafe(bc), 300), constants = consts },
      }
    end
    return {
      ok = false, errorCategory = "bytecode_failed",
      error = "getscriptbytecode failed: " .. tostringSafe(bc),
      name = entry.name, class = entry.class, path = entry.path,
      mode = "fallback", fallback = true,
      constants = constantsFallback(),
    }
  end

  return {
    ok = false, errorCategory = "missing_capability",
    error = "missing capability: getscriptbytecode (decompile failed: "
      .. tostringSafe(decompileErr) .. ")",
    name = entry.name, class = entry.class, path = entry.path,
    mode = "fallback", fallback = true,
    constants = constantsFallback(),
  }
end

-- registry_table: resolve a registry_find index/key (or a stored handle) to
-- a safe serialized handle so callers can inspect -- or explicitly invoke --
-- an entry without manually walking upvalues. Handles are minted by
-- LC.handleForEntry and stored on STATE.registryHandles; inspecting never
-- calls anything (invocation requires payload.invoke==true / action=="call").
HANDLERS.registry_table = function(payload)
  payload = payloadTable(payload)
  local entry, handle = LC.findRegistryEntry(payload)
  if entry == nil or type(entry) ~= "table" then
    error("registry entry not found: index/key/handle did not resolve to a registry table", 0)
  end
  local member = payload.member or payload.keyName or payload.functionName
  if member == nil and payload.invoke == true then member = payload.name end
  if type(member) == "string" and trimString(member) ~= "" then
    local v = rawget(entry, member)
    if v == nil then error("registry member not found: " .. member, 0) end
    local result = {
      handle = handle, alias = handle, member = member,
      type = typeofSafe(v), value = LC.serializeGraph(v, 0, {}),
    }
    if payload.invoke == true or payload.action == "call" then
      if not isFunctionValue(v) then
        error("registry member is not a function: " .. member, 0)
      end
      local fn = v
      local callArgs = {}
      if type(payload.args) == "table" then
        for i = 1, #payload.args do
          local okD, dv = pcall(deserializeValue, payload.args[i], 0)
          callArgs[i] = okD and dv or payload.args[i]
        end
      end
      local packed = packResults(pcall(function() return fn(unpackArgs(callArgs, 1, #callArgs)) end))
      if packed[1] ~= true then error("registry call failed: " .. tostringSafe(packed[2]), 0) end
      result.invoked = true
      local rc = packed.n - 1
      if rc == 1 then
        result.result = LC.serializeGraph(packed[2], 0, {})
      elseif rc > 1 then
        local arr = {}
        for i = 1, rc do arr[i] = LC.serializeGraph(packed[i + 1], 0, {}) end
        result.result = arr
      end
    end
    return result
  end
  local allKeys, entries = {}, {}
  for k in pairs(entry) do
    if type(k) == "string" then allKeys[#allKeys + 1] = k end
  end
  table.sort(allKeys)
  local totalKeys = #allKeys
 -- limit/depth are honoured here : the old code always emitted the
  -- first 100 keys at depth 0 and reported truncated=false. The 100-key hard
  -- cap is disclosed instead of being silent.
  local limit = math.floor(numField(payload, "limit", 100))
  if limit < 0 then error("invalid_argument: limit must be >= 0 (got " .. tostring(limit) .. ")", 0) end
  local hardCap = 100
  local effectiveLimit = limit
  if effectiveLimit > hardCap then effectiveLimit = hardCap end
  local graphDepth = math.floor(numField(payload, "depth", 0))
  if graphDepth < 0 then graphDepth = 0 end
  if graphDepth > 4 then graphDepth = 4 end
  local keys = {}
  for i = 1, math.min(totalKeys, effectiveLimit) do
    keys[#keys + 1] = allKeys[i]
    entries[allKeys[i]] = LC.serializeGraph(rawget(entry, allKeys[i]), graphDepth, {})
  end
  return {
    handle = handle, alias = handle, safeHandle = true,
    index = tostringSafe(payload.index or payload.key or ""),
    keys = keys, entries = entries, totalKeys = totalKeys,
    limit = limit, effectiveLimit = effectiveLimit, hardCap = hardCap,
    depth = graphDepth, effectiveDepth = graphDepth,
    truncated = totalKeys > #keys,
  }
end

-- connections_of(path): list the handlers connected to an instance signal
-- (OnClientEvent for remotes, Event otherwise). Primary source is the
-- executor's getconnections/getsignalconnections; when unavailable, an
-- additive Connect hook tap (signal:Connect) records future invocations
-- for payload.windowMs instead of pretending to enumerate past ones.
HANDLERS.connections_of = function(payload)
  payload = payloadTable(payload)
  local inst = LC.resolveRemoteInstance(payload)
  if inst == nil or not isInstanceValue(inst) then
    error("connections_of: path/remotePath/name did not resolve to an Instance", 0)
  end
  local cl = instanceClass(inst)
  local signalName = payload.signal or payload.event
  if signalName == nil or signalName == "" then
    if cl == "RemoteEvent" or cl == "UnreliableRemoteEvent" then
      signalName = "OnClientEvent"
    elseif cl == "BindableEvent" then
      signalName = "Event"
    else
      signalName = "Event"
    end
  end
  local okS, signal = pcall(function() return inst[signalName] end)
  if not okS or signal == nil then
    error("connections_of: signal not found: " .. tostringSafe(signalName) .. " on " .. instancePath(inst), 0)
  end
  local limit = math.floor(numField(payload, "limit", 200))
  if limit < 1 then limit = 1 end
  local connections, totalCount, source = {}, 0, "getconnections"
  local gcFn = resolveName("getconnections") or resolveName("getsignalconnections")
  if isFunctionValue(gcFn) then
    local okC, conns = pcall(gcFn, signal)
    if okC and type(conns) == "table" then
      for cidx, conn in pairs(conns) do
        totalCount = totalCount + 1
        if #connections < limit then
          local fn = safeIndex(conn, "Function") or safeIndex(conn, "function")
          local centry = {
            index = tostringSafe(cidx),
            enabled = safeIndex(conn, "Enabled"),
            foreign = safeIndex(conn, "Foreign"),
            thread = safeIndex(conn, "Thread") ~= nil,
          }
          if isFunctionValue(fn) then
            centry.functionHandle = LC.registerFunction(fn)
            centry["function"] = LC.serializeGraph(fn, 0, {})
            local ups = LC.upvaluesOf(fn)
            if type(ups) == "table" then
              local ulist = {}
              for uk, uv in pairs(ups) do
                ulist[#ulist + 1] = { index = tostringSafe(uk), value = LC.serializeGraph(uv, 0, {}) }
              end
              centry.upvalues = ulist
            end
          end
          connections[#connections + 1] = centry
        end
      end
    else
      source = "unavailable"
    end
  else
    source = "unavailable"
  end
  if source == "unavailable" and payload.listen == true then
    -- Hooking fallback: additive tap via Connect on the signal (never
    -- replaces game handlers), recording future fires until windowMs.
    if type(STATE.connectionsOfTaps) ~= "table" then STATE.connectionsOfTaps = {} end
    if type(STATE.connectionsOfBuffer) ~= "table" then STATE.connectionsOfBuffer = {} end
    local tapPath = instancePath(inst)
    local handler = function(...)
      if STATE.active == false then return end
      local argsPack = packResults(...)
      local serArgs = {}
      for ai = 1, argsPack.n do serArgs[ai] = LC.serializeGraph(argsPack[ai], 0, {}) end
      STATE.connectionsOfBuffer[#STATE.connectionsOfBuffer + 1] = { path = tapPath, signal = signalName, args = serArgs, when = osDateISO() }
      if #STATE.connectionsOfBuffer > 500 then table.remove(STATE.connectionsOfBuffer, 1) end
    end
    local okTap, conn = pcall(function() return signal:Connect(handler) end)
    if okTap and conn ~= nil then
      STATE.connectionsOfTaps[tapPath] = conn
      local windowMs = math.floor(numField(payload, "windowMs", 5000))
      if windowMs < 100 then windowMs = 100 end
      if windowMs > 60000 then windowMs = 60000 end
      spawnThread(function()
        waitSeconds(windowMs / 1000)
        pcall(function() conn:Disconnect() end)
        if STATE.connectionsOfTaps[tapPath] == conn then STATE.connectionsOfTaps[tapPath] = nil end
      end)
      return {
        path = tapPath, remotePath = tapPath, name = instanceName(inst), class = cl,
        signal = signalName, connections = {}, totalCount = 0, truncated = false,
        source = "connect-hook", listening = true, windowMs = windowMs,
        note = "getconnections unavailable; additive Connect tap installed on " .. signalName .. " for windowMs (future invocations buffer in STATE.connectionsOfBuffer)",
        buffered = #(STATE.connectionsOfBuffer or {}),
      }
    end
    source = "unavailable"
  end
  return {
    path = instancePath(inst), remotePath = instancePath(inst),
    name = instanceName(inst), class = cl, signal = signalName,
    connections = connections, totalCount = totalCount,
    truncated = totalCount > #connections, source = source,
    buffered = type(STATE.connectionsOfBuffer) == "table" and #STATE.connectionsOfBuffer or 0,
    note = source == "unavailable" and "getconnections/getsignalconnections unavailable or failed; pass listen:true for a Connect-hook tap" or nil,
  }
end

-- upvalues(fn): resolve a function (registry handle+member, instance path +
-- member/signal connection, or global name[+member]) and serialize its
-- upvalue graph. Capability-gated on getupvalues/debug.getupvalues.
HANDLERS.upvalues = function(payload)
  payload = payloadTable(payload)
  local fn, source = nil, "unresolved"
  -- fn_* functionHandle (connections_of/search_gc/function_protos) resolves
  -- through the function-handle store before the reg_* path, so it is never
  -- misreported as an unknown registry handle.
  if payload.functionHandle ~= nil
    or (type(payload.handle) == "string" and string.sub(payload.handle, 1, 3) == "fn_")
    or (type(payload.alias) == "string" and string.sub(payload.alias, 1, 3) == "fn_") then
    fn, source = LC.resolveFunction(payload)
  end
  local hasHandle = type(payload.handle) == "string" or type(payload.alias) == "string"
  local hasIndex = payload.index ~= nil
  if fn ~= nil then
    -- resolved via function-handle above
  elseif hasHandle or hasIndex then
    local member = payload.member or payload.keyName or payload.functionName or payload.name
    if member == nil and payload.index == nil then member = payload.key end
    local entry = LC.findRegistryEntry(payload)
    if entry == nil and hasHandle and not hasIndex then
      -- Accept the numeric index registry_find emits in the handle position too.
      entry = LC.findRegistryEntry({ index = payload.handle or payload.alias })
    end
    if entry == nil or type(entry) ~= "table" then
      local rawHandle = payload.handle or payload.alias
      if hasIndex then
        error("upvalues: registry index '" .. tostringSafe(payload.index) .. "' not found (pass the reg_* handle from registry_table, or the numeric index from registry_find)", 0)
      elseif type(rawHandle) == "string" and string.match(rawHandle, "^reg_") ~= nil then
        error("upvalues: registry handle '" .. rawHandle .. "' is not minted in this session (call registry_table first)", 0)
      elseif type(rawHandle) == "string" and tonumber(rawHandle) ~= nil then
        error("upvalues: registry index '" .. rawHandle .. "' not found (use the numeric index from registry_find)", 0)
      else
        error("upvalues: invalid registry handle '" .. tostringSafe(rawHandle) .. "' (expected a reg_* handle or a numeric registry index)", 0)
      end
    end
    if type(member) ~= "string" or member == "" then
      error("upvalues: registry entry resolved but no member given (member:'FireServer' style required; an entry table is not a function)", 0)
    end
    local v = rawget(entry, member)
    if v == nil then
      error("upvalues: registry member '" .. member .. "' not found on the resolved registry entry", 0)
    end
    if not isFunctionValue(v) then
      error("upvalues: registry member '" .. member .. "' is " .. typeofSafe(v) .. ", not a function", 0)
    end
    fn = v
    source = "registry-handle:" .. member
  elseif type(payload.path) == "string" or type(payload.remotePath) == "string" or type(payload.target) == "string" then
    local inst = LC.resolveRemoteInstance(payload)
    if inst ~= nil then
      local member = payload.member or payload.functionName or payload.event or payload.signal
      if type(member) == "string" and member ~= "" then
        local v = safeIndex(inst, member)
        if typeofSafe(v) == "RBXScriptSignal" then
          local gcFn = resolveName("getconnections") or resolveName("getsignalconnections")
          if isFunctionValue(gcFn) then
            local okC, conns = pcall(gcFn, v)
            local cidx = math.floor(numField(payload, "connectionIndex", 1))
            if okC and type(conns) == "table" then
              local conn = conns[cidx]
              fn = conn ~= nil and (safeIndex(conn, "Function") or safeIndex(conn, "function")) or nil
              source = "signal-connection:" .. member .. "[" .. tostring(cidx) .. "]"
            end
          end
        else
          fn = v
          source = "instance-member:" .. member
        end
      end
    end
  elseif type(payload.name) == "string" then
    fn = resolveName(payload.name)
    source = "global:" .. payload.name
    local member = payload.member or payload.keyName
    if type(member) == "string" and type(fn) == "table" then
      fn = safeIndex(fn, member)
      source = source .. "." .. member
    end
  end
  if not isFunctionValue(fn) then
    error("upvalues: could not resolve a function (need handle+member, path+member/signal, or name)", 0)
  end
  local ups = LC.upvaluesOf(fn)
  if type(ups) ~= "table" then
    error("missing capability: getupvalues/debug.getupvalues (unavailable or failed for this function)", 0)
  end
  local list = {}
  for k, v in pairs(ups) do
    list[#list + 1] = { index = tostringSafe(k), value = LC.serializeGraph(v, 0, {}) }
  end
  -- Additive paging: pairs() order is unspecified, so sort by index (numeric
  -- when both parse) before slicing; totalCount stays the full count.
  table.sort(list, function(a, b)
    local na, nb = tonumber(a.index), tonumber(b.index)
    if na ~= nil and nb ~= nil then return na < nb end
    return tostringSafe(a.index) < tostringSafe(b.index)
  end)
  local pagingOffsetVal = pagingOffset(payload)
  local limitRaw = payload.limit
  local pageLimit = #list
  if limitRaw ~= nil then
    local ln = tonumber(limitRaw)
    if ln == nil or ln < 0 then
      error("invalid_argument: limit must be a non-negative number (got " .. tostringSafe(limitRaw) .. ")", 0)
    end
    pageLimit = math.floor(ln)
  end
  local page = {}
  local pageEnd = math.min(pagingOffsetVal + pageLimit, #list)
  for i = pagingOffsetVal + 1, pageEnd do
    page[#page + 1] = list[i]
  end
  return {
    ["function"] = tostringSafe(fn), source = source,
    functionHandle = LC.registerFunction(fn),
    upvalues = page, count = #list, totalCount = #list,
    truncated = pageEnd < #list, offset = pagingOffsetVal, limit = pageLimit,
    pageCount = #page,
  }
end

HANDLERS.get_upvalues = HANDLERS.upvalues

-- script_grep: search LIVE script bytecode (getscriptbytecode) for a plain
-- query string. Bytecode embeds the string constants, so constant-bearing
-- needles (remote names, URLs, messages) match without decompiling. Roots
-- scope the scan; Players character duplicates can be excluded. totalCount
-- counts every match found (even past the stored-match limit).
HANDLERS.script_grep = function(payload)
  payload = payloadTable(payload)
  local query = payload.query
  if type(query) ~= "string" or trimString(query) == "" then query = payload.pattern end
  if type(query) ~= "string" or trimString(query) == "" then query = payload.text end
  if type(query) ~= "string" or trimString(query) == "" then
    error("missing payload field: query (non-empty string expected)", 0)
  end
  local bytecodeFn = resolveName("getscriptbytecode")
  if not isFunctionValue(bytecodeFn) then
    error("missing capability: getscriptbytecode", 0)
  end
  local caseSensitive = payload.caseSensitive == true
  local limit = math.floor(numField(payload, "limit", 100))
  if limit < 1 then limit = 1 end
  if limit > 5000 then limit = 5000 end
  local maxPerScript = math.floor(numField(payload, "maxMatchesPerScript", 5))
  if maxPerScript < 1 then maxPerScript = 1 end
  local excludePlayers = payload.excludePlayersCharacters == true or payload.excludeCharacterDuplicates == true
  local excludes = {}
  if type(payload.exclude) == "string" then excludes = { payload.exclude }
  elseif type(payload.exclude) == "table" then excludes = payload.exclude end

  local insts, seen = {}, {}
  local function addScript(inst)
    if isInstanceValue(inst) and isScriptClass(instanceClass(inst)) and not seen[inst] then
      seen[inst] = true
      insts[#insts + 1] = inst
    end
  end
  local rootStrs = {}
  if type(payload.roots) == "table" then
    for i = 1, #payload.roots do rootStrs[#rootStrs + 1] = payload.roots[i] end
  elseif type(payload.roots) == "string" then
    rootStrs = { payload.roots }
  end
  if type(payload.root) == "string" and trimString(payload.root) ~= "" then
    rootStrs[#rootStrs + 1] = payload.root
  end
  if #rootStrs > 0 then
    for i = 1, #rootStrs do
      local rootStr = rootStrs[i]
      local okR, rootInst = pcall(resolveInstancePath, rootStr)
      if not okR or not isInstanceValue(rootInst) then
        error("script_grep root not found: " .. tostringSafe(rootStr), 0)
      end
      addScript(rootInst)
      local okD, descs = pcall(getDescendantsList, rootInst)
      if okD and type(descs) == "table" then
        for j = 1, #descs do addScript(descs[j]) end
      end
    end
  else
    insts = collectScriptInstances()
    for i = 1, #insts do seen[insts[i]] = true end
  end

  local needle = caseSensitive and query or string.lower(query)
  local matches, totalCount, scriptsScanned, skippedChars, errors = {}, 0, 0, 0, 0
  for i = 1, #insts do
    local inst = insts[i]
    local e = scriptEntry(inst)
    local path = e.path
    if excludePlayers and LC.isCharacterPath(path) then
      skippedChars = skippedChars + 1
    else
      local excluded = false
      for j = 1, #excludes do
        local ex = tostringSafe(excludes[j])
        if ex ~= "" and (ciContains(e.name, ex) or ciContains(path, ex)) then excluded = true; break end
      end
      if not excluded then
        scriptsScanned = scriptsScanned + 1
        local ok, bc = pcall(bytecodeFn, inst)
        if not ok or type(bc) ~= "string" then
          errors = errors + 1
        else
          local hay = caseSensitive and bc or string.lower(bc)
          local perScript, pos = 0, 1
          while pos <= #hay do
            local s, en = string.find(hay, needle, pos, true)
            if s == nil then break end
            totalCount = totalCount + 1
            perScript = perScript + 1
            if #matches < limit and perScript <= maxPerScript then
              local a = math.max(1, s - 60)
              local b = math.min(#bc, en + 60)
              local rawSnippet = string.sub(bc, a, b)
              -- Bytecode is binary: report printable ASCII, dots elsewhere,
              -- so the snippet survives JSON serialization intact.
              local snippet = string.gsub(rawSnippet, ".", function(c)
                local byte = string.byte(c)
                if byte ~= nil and byte >= 32 and byte < 127 then return c end
                return "."
              end)
              matches[#matches + 1] = {
                script = path, scriptPath = path, path = path,
                name = e.name, class = e.class,
                snippet = snippet, offset = s,
              }
            end
            pos = en + 1
          end
        end
      end
    end
  end
  return {
    matches = matches, query = query,
    totalCount = totalCount, total = totalCount,
    truncated = totalCount > #matches,
    scriptsScanned = scriptsScanned,
    scriptsSkippedCharacterDuplicates = skippedChars,
    errors = errors, limit = limit,
  }
end

-- Screenshot: dispatch the executor capture function when the scan proves
-- one exists. Resolution order and the zero-arg pcall shape follow
-- probe.screenshot_capture (takescreenshot -> takesscreenshot -> screenshot,
-- pcall(fn) with no args); no other call shape is guessed. The result is
-- normalized to {ok=true, base64, dataBase64, mimeType, width?, height?}
-- or {ok=false, error=...} so the host tool never mistakes a failure for
-- image data.

HANDLERS.screenshot = function(payload)
  local function b64encode(s)
    local alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
    local out = {}
    local n = #s
    local i = 1
    while i <= n do
      local a = string.byte(s, i)
      local b = string.byte(s, i + 1)
      local c = string.byte(s, i + 2)
      local x = a * 65536 + (b or 0) * 256 + (c or 0)
      local p1 = math.floor(x / 262144) % 64 + 1
      local p2 = math.floor(x / 4096) % 64 + 1
      table.insert(out, string.sub(alphabet, p1, p1))
      table.insert(out, string.sub(alphabet, p2, p2))
      if b == nil then
        table.insert(out, "==")
      else
        local p3 = math.floor(x / 64) % 64 + 1
        table.insert(out, string.sub(alphabet, p3, p3))
        if c == nil then
          table.insert(out, "=")
        else
          local p4 = x % 64 + 1
          table.insert(out, string.sub(alphabet, p4, p4))
        end
      end
      i = i + 3
    end
    return table.concat(out)
  end
  local function looksBase64(s)
    if type(s) ~= "string" or #s < 16 then return false end
    return string.match(s, "^[A-Za-z0-9+/=%s]+$") ~= nil
  end
  local function mimeOf(s)
    if string.byte(s, 1) == 255 and string.byte(s, 2) == 216 then return "image/jpeg" end
    -- Already-base64 payloads: JPEG starts "/9j/", PNG starts "iVBOR".
    if string.sub(s, 1, 4) == "/9j/" then return "image/jpeg" end
    if string.sub(s, 1, 5) == "iVBOR" then return "image/png" end
    return "image/png"
  end
  local function normalize(raw, via, width, height)
    if type(raw) ~= "string" or raw == "" then
      return { ok = false, error = "screenshot via " .. tostringSafe(via) .. " returned no image data (got " .. typeofSafe(raw) .. ")" }
    end
    local encoded
    local mimeType = mimeOf(raw)
    local isJpeg = string.byte(raw, 1) == 255 and string.byte(raw, 2) == 216
    local isPng = string.byte(raw, 1) == 137 and string.byte(raw, 2) == 80
    local byteLength = #raw
    if isPng or isJpeg then
      encoded = b64encode(raw)
    elseif looksBase64(raw) then
      encoded = string.gsub(raw, "%s+", "")
      -- Decoded-size estimate for the already-base64 branch: 3 bytes per
      -- 4 chars, minus trailing padding (exact for canonical padded input).
      local pad = 0
      if string.sub(encoded, #encoded, #encoded) == "=" then pad = pad + 1 end
      if string.sub(encoded, #encoded - 1, #encoded - 1) == "=" then pad = pad + 1 end
      byteLength = math.floor(#encoded * 3 / 4) - pad
    else
      encoded = b64encode(raw)
    end
    local out = {
      ok = true, base64 = encoded, dataBase64 = encoded,
      mimeType = mimeType, via = via, byteLength = byteLength,
    }
    local w = tonumber(width)
    if w ~= nil then out.width = w end
    local h = tonumber(height)
    if h ~= nil then out.height = h end
    return out
  end
  local candidates = { "takescreenshot", "takesscreenshot", "screenshot" }
  local fn, usedName = nil, nil
  for i = 1, #candidates do
    local cand = resolveName(candidates[i])
    if isFunctionValue(cand) then fn, usedName = cand, candidates[i] break end
  end
  if fn == nil then
    return { ok = false, error = "missing capability: takescreenshot/takesscreenshot/screenshot (executor provides no capture function; use the host window capture)" }
  end
  local ok, out = pcall(fn)
  if not ok then
    return { ok = false, error = "screenshot via " .. tostringSafe(usedName) .. " failed: " .. tostringSafe(out) }
  end
  if type(out) == "table" then
    local raw = nil
    for _, field in ipairs({ "dataBase64", "base64", "data", "bytes", "content" }) do
      local v = safeIndex(out, field)
      if type(v) == "string" and v ~= "" then raw = v break end
    end
    if raw == nil then
      return { ok = false, error = "screenshot via " .. tostringSafe(usedName) .. " returned a table without image data (fields: dataBase64/base64/data/bytes/content)" }
    end
    return normalize(raw, usedName, safeIndex(out, "width"), safeIndex(out, "height"))
  end
  return normalize(out, usedName, nil, nil)
end

-- Input ---------------------------------------------------------------

local function getService(name)
  if GAME ~= nil then
    local ok, svc = pcall(function() return GAME:GetService(name) end)
    if ok and svc ~= nil then return svc end
  end
  return resolveName(name)
end

-- Luau allows only 200 active locals per function. This self-contained input
-- helper/handler section therefore runs in a one-shot closure: its many
-- declarations are local to the closure instead of the main chunk (which is
-- already near the cap). HANDLERS is an upvalue, so registrations still land
-- on the shared table. The body is intentionally left unindented so static
-- test anchors keep matching.
(function()
local function enumKeyCodeFor(key)
  -- Returns (enumValueOrNil, originalKey, enumNameOrNil)
  local EnumGlobal = safeIndex(GENv, "Enum") or safeIndex(_G, "Enum")
  if EnumGlobal == nil then return nil, key, nil end
  local KeyCodeEnum = safeIndex(EnumGlobal, "KeyCode")
  if KeyCodeEnum == nil then return nil, key, nil end
  if type(key) == "string" then
    local v = safeIndex(KeyCodeEnum, key)
    if v ~= nil then return v, key, key end
    if #key == 1 then
      local up = string.upper(key)
      local v2 = safeIndex(KeyCodeEnum, up)
      if v2 ~= nil then return v2, key, up end
    end
  end
  return nil, key, nil
end

local function mouseButtonEnum(button)
  local isRight = false
  if type(button) == "number" and button == 2 then isRight = true end
  if type(button) == "string" then
    local b = string.lower(button)
    if b == "right" or b == "2" or b == "mouse2" or b == "mousebutton2" then isRight = true end
  end
  local EnumGlobal = safeIndex(GENv, "Enum") or safeIndex(_G, "Enum")
  if EnumGlobal ~= nil then
    local UIT = safeIndex(EnumGlobal, "UserInputType")
    if UIT ~= nil then
      local v = safeIndex(UIT, isRight and "MouseButton2" or "MouseButton1")
      if v ~= nil then return v, isRight end
    end
  end
  return isRight and 2 or 1, isRight
end

local function createVirtualInput()
  local uis = getService("UserInputService")
  if uis == nil then return nil end
  local createFn = safeIndex(uis, "CreateVirtualInput")
  if not isFunctionValue(createFn) then return nil end
  local ok, vi = pcall(function() return uis:CreateVirtualInput() end)
  if ok and vi ~= nil then return vi end
  return nil
end

-- Windows virtual-key codes by Enum.KeyCode name. Some executors (Frost)
-- accept ONLY numeric VK codes in keyclick/keypress (string and EnumItem
-- args error with "number expected"); others accept strings/EnumItems.
-- Derived VK forms are appended AFTER the original candidate forms so
-- behavior on string-accepting executors is unchanged.
local VK_BY_KEYCODE_NAME = {
  Backspace = 8, Tab = 9, Return = 13, Enter = 13, Escape = 27, Space = 32,
  CapsLock = 20, LeftShift = 160, RightShift = 161, LeftControl = 162,
  RightControl = 163, LeftAlt = 164, RightAlt = 165, Shift = 160,
  Control = 162, Alt = 164, Up = 38, Down = 40, Left = 37, Right = 39,
  Insert = 45, Delete = 46, Home = 36, End = 35, PageUp = 33, PageDown = 34,
  Semicolon = 186, Equals = 187, Comma = 188, Minus = 189, Period = 190,
  Slash = 191, BackQuote = 192, LeftBracket = 219, BackSlash = 220,
  RightBracket = 221, Quote = 222,
  Zero = 48, One = 49, Two = 50, Three = 51, Four = 52, Five = 53,
  Six = 54, Seven = 55, Eight = 56, Nine = 57,
  F1 = 112, F2 = 113, F3 = 114, F4 = 115, F5 = 116, F6 = 117,
  F7 = 118, F8 = 119, F9 = 120, F10 = 121, F11 = 122, F12 = 123,
}
for _vkI = 0, 25 do VK_BY_KEYCODE_NAME[string.char(65 + _vkI)] = 65 + _vkI end

local function vkCodeForCandidate(c)
  local tc = type(c)
  if tc == "number" then return c end
  if tc == "string" then
    if VK_BY_KEYCODE_NAME[c] ~= nil then return VK_BY_KEYCODE_NAME[c] end
    if #c == 1 then
      local up = string.upper(c)
      if VK_BY_KEYCODE_NAME[up] ~= nil then return VK_BY_KEYCODE_NAME[up] end
      local punct = {
        [" "] = 32, ["\t"] = 9, ["\n"] = 13, [";"] = 186, ["="] = 187,
        [","] = 188, ["-"] = 189, ["."] = 190, ["/"] = 191, ["`"] = 192,
        ["["] = 219, ["\\"] = 220, ["]"] = 221, ["'"] = 222,
      }
      return punct[c]
    end
    return nil
  end
  local okName, nm = pcall(function() return c.Name end)
  if okName and type(nm) == "string" then return VK_BY_KEYCODE_NAME[nm] end
  return nil
end

local function tapKeyWithExecutor(keyCandidates)
  -- keyCandidates: ordered list of argument forms to try for a tap.
  -- Expanded with derived numeric VK forms appended (see VK table above).
  local expanded = {}
  for i = 1, #keyCandidates do expanded[#expanded + 1] = keyCandidates[i] end
  for i = 1, #keyCandidates do
    local vk = vkCodeForCandidate(keyCandidates[i])
    if vk ~= nil then expanded[#expanded + 1] = vk end
  end
  local clickFn = resolveName("keyclick")
  if isFunctionValue(clickFn) then
    for i = 1, #expanded do
      local ok = pcall(clickFn, expanded[i])
      if ok then return true, "keyclick" end
    end
  end
  local pressFn = resolveName("keypress")
  local releaseFn = resolveName("keyrelease")
  if isFunctionValue(pressFn) and isFunctionValue(releaseFn) then
    for i = 1, #expanded do
      local okPress = pcall(pressFn, expanded[i])
      if okPress then
        pcall(releaseFn, expanded[i])
        return true, "keypress+keyrelease"
      end
    end
  end
  local pressOnlyFn = pressFn
  if isFunctionValue(pressOnlyFn) then
    -- keypress without keyrelease: a lone press tap (some executors pair
    -- press+release internally for a single keypress call).
    for i = 1, #expanded do
      local okPress = pcall(pressOnlyFn, expanded[i])
      if okPress then return true, "keypress" end
    end
  end
  return false, nil
end

HANDLERS.click = function(payload)
  payload = payloadTable(payload)
  local x = tonumber(payload.x)
  local y = tonumber(payload.y)
  if x == nil then error("missing payload field: x (number expected)", 0) end
  if y == nil then error("missing payload field: y (number expected)", 0) end
  local function readProp(inst, prop)
    if inst == nil then return nil end
    local ok, v = pcall(function() return inst[prop] end)
    if ok then return v end
    return nil
  end
  -- Coordinate honesty: click coordinates are viewport pixels.
  -- Clamp into the live camera viewport (points outside are swallowed by the
  -- GUI hit test), echo requested vs effective, and report the GUI objects at
  -- the point so a miss is diagnosable instead of a silent {ok:true}.
  local reqX, reqY = x, y
  x = math.floor(x + 0.5)
  y = math.floor(y + 0.5)
  local viewportW, viewportH = nil, nil
  local ws = getService("Workspace")
  if ws ~= nil then
    local cam = readProp(ws, "CurrentCamera")
    if cam ~= nil then
      local vp = readProp(cam, "ViewportSize")
      viewportW = tonumber(readProp(vp, "X"))
      viewportH = tonumber(readProp(vp, "Y"))
    end
  end
  local clamped = false
  if viewportW ~= nil and viewportH ~= nil and viewportW > 0 and viewportH > 0 then
    local cx, cy = x, y
    if cx < 0 then cx = 0 elseif cx > viewportW - 1 then cx = viewportW - 1 end
    if cy < 0 then cy = 0 elseif cy > viewportH - 1 then cy = viewportH - 1 end
    if cx ~= x or cy ~= y then clamped = true end
    x, y = cx, cy
  end
  local rateLimitMs = tonumber(payload.rateLimitMs)
  local nowMs = osClockMs()
  if rateLimitMs ~= nil and rateLimitMs > 0 and type(STATE.lastClickAt) == "number" then
    local elapsed = nowMs - STATE.lastClickAt
    if elapsed < rateLimitMs then
      error("click rate-limited: retry after " .. tostring(math.ceil(rateLimitMs - elapsed)) .. "ms", 0)
    end
  end
  STATE.lastClickAt = nowMs
  local hit = {}
  local function collectHits(rootName, rootInst)
    if not isInstanceValue(rootInst) then return end
    local ok, objs = pcall(function() return rootInst:GetGuiObjectsAtPosition(x, y) end)
    if not ok or type(objs) ~= "table" then return end
    for i = 1, #objs do
      if #hit >= 12 then return end
      local o = objs[i]
      if isInstanceValue(o) then
        hit[#hit + 1] = {
          root = rootName, path = instancePath(o), class = instanceClass(o),
          active = readProp(o, "Active") == true,
          visible = readProp(o, "Visible") ~= false,
          displayOrder = tonumber(readProp(o, "DisplayOrder")),
        }
      end
    end
  end
  local players = getService("Players")
  if players ~= nil then
    local okPg, pg = pcall(function() return players.LocalPlayer.PlayerGui end)
    if okPg then collectHits("PlayerGui", pg) end
  end
  local gethuiFn = resolveName("gethui")
  if isFunctionValue(gethuiFn) then
    local okH, hui = pcall(gethuiFn)
    if okH then collectHits("CoreGui", hui) end
  end
  local button = payload.button
  if button == nil then button = 1 end
  local btnEnum, isRight = mouseButtonEnum(button)
  local buttonLabel = isRight and "right" or "left"
  local moveFn = resolveName("mousemoveabs")
  local base = {
    requestedX = reqX, requestedY = reqY,
    viewport = (viewportW ~= nil) and { w = viewportW, h = viewportH, width = viewportW, height = viewportH } or nil,
    clamped = clamped, hit = hit, hitCount = #hit, retryAfterMs = 0,
  }

  -- 1) VirtualInputManager legacy path. Move the cursor first: a button event
  -- without a preceding move is hit-tested against the stale cursor position.
  local vim = getService("VirtualInputManager")
  if vim ~= nil and isFunctionValue(safeIndex(vim, "SendMouseButtonEvent")) then
    if isFunctionValue(moveFn) then pcall(moveFn, x, y) end
    pcall(function() vim:SendMouseMoveEvent(x, y, false) end)
    local okDown, errDown = pcall(function()
      return vim:SendMouseButtonEvent(x, y, btnEnum, true, false)
    end)
    if okDown then
      pcall(function() return vim:SendMouseButtonEvent(x, y, btnEnum, false, false) end)
      base.x, base.y = x, y
      base.button, base.method = buttonLabel, "VirtualInputManager.SendMouseButtonEvent"
      return base
    end
    -- fall through to modern / executor paths on failure
    local _ = errDown
  end

  -- 2) Modern VirtualInput via UserInputService:CreateVirtualInput().
  local vi = createVirtualInput()
  if vi ~= nil and isFunctionValue(safeIndex(vi, "SendMouseButton")) then
    local Vector2Global = safeIndex(GENv, "Vector2") or safeIndex(_G, "Vector2")
    local pos = nil
    if Vector2Global ~= nil then
      local okPos, p = pcall(function() return Vector2Global.new(x, y) end)
      if okPos then pos = p end
    end
    if pos ~= nil then
      local okAll = pcall(function()
        vi:SendMousePosition(pos)
        vi:SendMouseButton(pos, btnEnum, true, 1)
        vi:SendMouseButton(pos, btnEnum, false, 1)
      end)
      if okAll then
        base.x, base.y = x, y
        base.button, base.method = buttonLabel, "VirtualInput.CreateVirtualInput/SendMouseButton"
        return base
      end
    end
  end

  -- 3) Executor wrappers.
  local clickName = isRight and "mouse2click" or "mouse1click"
  local clickFn = resolveName(clickName)
  if isFunctionValue(clickFn) then
    if isFunctionValue(moveFn) then pcall(moveFn, x, y) end
    local ok = pcall(clickFn, x, y)
    if not ok then ok = pcall(clickFn) end
    if ok then
      base.x, base.y = x, y
      base.button, base.method = buttonLabel, clickName
      return base
    end
    error("missing capability: " .. clickName .. " call failed at (" .. tostring(x) .. "," .. tostring(y) .. ")", 0)
  end
  local pressName = isRight and "mouse2press" or "mouse1press"
  local releaseName = isRight and "mouse2release" or "mouse1release"
  local pressFn = resolveName(pressName)
  local releaseFn = resolveName(releaseName)
  -- mouse2press/mouse2release are documented family members of mouse2click
  -- in the catalog aliases; fall back to the mouse1 pair only for left clicks.
  if not isRight and not isFunctionValue(pressFn) then
    pressFn = resolveName("mouse1press")
    pressName = "mouse1press"
  end
  if not isRight and not isFunctionValue(releaseFn) then
    releaseFn = resolveName("mouse1release")
    releaseName = "mouse1release"
  end
  if isFunctionValue(pressFn) and isFunctionValue(releaseFn) then
    if isFunctionValue(moveFn) then pcall(moveFn, x, y) end
    local okPress = pcall(pressFn, x, y)
    if not okPress then okPress = pcall(pressFn) end
    pcall(releaseFn, x, y)
    if okPress then
      base.x, base.y = x, y
      base.button, base.method = buttonLabel, pressName .. "+" .. releaseName
      return base
    end
  end

  error("missing capability: VirtualInputManager.SendMouseButtonEvent, "
    .. "UserInputService.CreateVirtualInput/SendMouseButton, mouse1click, mouse2click, mousemoveabs", 0)
end

HANDLERS.key_press = function(payload)
  local key = payload.key
  if key == nil then error("missing payload field: key (string/number expected)", 0) end
  local enumVal, _origKey, enumName = enumKeyCodeFor(key)

  local vim = getService("VirtualInputManager")
  if vim ~= nil and enumVal ~= nil
    and isFunctionValue(safeIndex(vim, "SendKeyEvent")) then
    local ok = pcall(function()
      vim:SendKeyEvent(true, enumVal, false)
      vim:SendKeyEvent(false, enumVal, false)
    end)
    if not ok then
      -- Alternate documented arg order (keyCode first) on executors whose
      -- VIM binding expects it; harmless when it also fails.
      ok = pcall(function()
        vim:SendKeyEvent(enumVal, true, false)
        vim:SendKeyEvent(enumVal, false, false)
      end)
    end
    if ok then
      return { key = tostringSafe(key), method = "VirtualInputManager.SendKeyEvent", enum = enumName }
    end
  end

  local vi = createVirtualInput()
  if vi ~= nil and enumVal ~= nil and isFunctionValue(safeIndex(vi, "SendKey")) then
    local ok = pcall(function()
      vi:SendKey(true, enumVal, false)
      vi:SendKey(false, enumVal, false)
    end)
    if ok then
      return { key = tostringSafe(key), method = "VirtualInput.SendKey", enum = enumName }
    end
  end

  local candidates = {}
  if enumVal ~= nil then table.insert(candidates, enumVal) end
  table.insert(candidates, key)
  if type(key) == "string" and #key == 1 then table.insert(candidates, string.upper(key)) end
  local tapped, how = tapKeyWithExecutor(candidates)
  if tapped then
    return { key = tostringSafe(key), method = how, enum = enumName }
  end

  error("missing capability: VirtualInputManager.SendKeyEvent, VirtualInput.SendKey, keyclick, keypress/keyrelease", 0)
end

local DIGIT_KEYCODE_NAMES = {
  ["0"] = "Zero", ["1"] = "One", ["2"] = "Two", ["3"] = "Three", ["4"] = "Four",
  ["5"] = "Five", ["6"] = "Six", ["7"] = "Seven", ["8"] = "Eight", ["9"] = "Nine",
}
local PUNCT_KEYCODE_NAMES = {
  [" "] = "Space", ["\n"] = "Return", ["\r"] = "Return", ["\t"] = "Tab",
  ["-"] = "Minus", ["="] = "Equals", ["."] = "Period", [","] = "Comma",
  ["/"] = "Slash", ["\\"] = "BackSlash", [";"] = "Semicolon", ["'"] = "Quote",
  ["["] = "LeftBracket", ["]"] = "RightBracket",
}

local function keyCodeEnumForChar(ch)
  local EnumGlobal = safeIndex(GENv, "Enum") or safeIndex(_G, "Enum")
  if EnumGlobal == nil then return nil end
  local KeyCodeEnum = safeIndex(EnumGlobal, "KeyCode")
  if KeyCodeEnum == nil then return nil end
  local name = nil
  if DIGIT_KEYCODE_NAMES[ch] ~= nil then
    name = DIGIT_KEYCODE_NAMES[ch]
  elseif PUNCT_KEYCODE_NAMES[ch] ~= nil then
    name = PUNCT_KEYCODE_NAMES[ch]
  elseif ch:match("%a") then
    name = string.upper(ch)
  else
    return nil
  end
  return safeIndex(KeyCodeEnum, name)
end

local function sendKeyEnumTap(sendFn, enumVal)
  -- sendFn(enumVal, isDown) performs one transition.
  local okDown = pcall(sendFn, enumVal, true)
  pcall(sendFn, enumVal, false)
  return okDown
end

HANDLERS.type_text = function(payload)
  payload = payloadTable(payload)
  local text = payload.text
  if type(text) ~= "string" then
    error("missing payload field: text (string expected)", 0)
  end
 -- Focus honesty : typing with no focused TextBox leaks gameplay
  -- hotkeys (W walked the character). Refuse unless the caller explicitly
  -- allows it, and report whether the text actually landed.
  local uis = getService("UserInputService")
  local focusedBox, focusChecked = nil, false
  if uis ~= nil then
    local okGf, gf = pcall(function() return uis:GetFocusedTextBox() end)
    if okGf then
      focusChecked = true
      if isInstanceValue(gf) then focusedBox = gf end
    end
  end
  if focusChecked and focusedBox == nil and payload.allowUnfocused ~= true then
    error("type_text: refused: no focused TextBox (focus a text field first, or pass allowUnfocused:true)", 0)
  end
  local beforeText = nil
  if focusedBox ~= nil then
    local okBt, bt = pcall(function() return focusedBox.Text end)
    if okBt and type(bt) == "string" then beforeText = bt end
  end
  local function finish(res)
    res.focusVerified = focusChecked and focusedBox ~= nil
    if focusedBox ~= nil then
      local okP, pth = pcall(instancePath, focusedBox)
      res.focusedTextBox = okP and pth or instanceName(focusedBox)
    end
    if beforeText ~= nil then
      local okAt, at = pcall(function() return focusedBox.Text end)
      if okAt and type(at) == "string" then
        res.textBefore = string.sub(beforeText, 1, 120)
        res.textAfter = string.sub(at, 1, 200)
        res.verified = at ~= beforeText
        if not res.verified then
          res.note = "keys were sent but the focused TextBox text did not change; the control may ignore synthetic input"
        end
      end
    elseif focusChecked then
      res.note = "no focused TextBox: allowUnfocused was set, so keys may reach gameplay controls"
    end
    return res
  end

  -- 1) VirtualInputManager.SendKeyEvent, one key event per character.
  local vim = getService("VirtualInputManager")
  if vim ~= nil and isFunctionValue(safeIndex(vim, "SendKeyEvent")) then
    local typed, skipped = 0, {}
    for i = 1, #text do
      local ch = string.sub(text, i, i)
      local enumVal = keyCodeEnumForChar(ch)
      if enumVal ~= nil then
        local ok = sendKeyEnumTap(function(ev, isDown)
          return vim:SendKeyEvent(isDown, ev, false)
        end, enumVal)
        if ok then typed = typed + 1 else table.insert(skipped, ch) end
      else
        table.insert(skipped, ch)
      end
    end
    if typed > 0 then
      return finish({
        method = "VirtualInputManager.SendKeyEvent", typed = typed,
        skipped = skipped, textLength = #text,
      })
    end
  end

  -- 2) Modern VirtualInput.SendKey, one key per character.
  local vi = createVirtualInput()
  if vi ~= nil and isFunctionValue(safeIndex(vi, "SendKey")) then
    local typed, skipped = 0, {}
    for i = 1, #text do
      local ch = string.sub(text, i, i)
      local enumVal = keyCodeEnumForChar(ch)
      if enumVal ~= nil then
        local ok = sendKeyEnumTap(function(ev, isDown)
          return vi:SendKey(isDown, ev, false)
        end, enumVal)
        if ok then typed = typed + 1 else table.insert(skipped, ch) end
      else
        table.insert(skipped, ch)
      end
    end
    if typed > 0 then
      return finish({ method = "VirtualInput.SendKey", typed = typed, skipped = skipped, textLength = #text })
    end
  end

  -- 3) Executor keyclick/keypress per character.
  local hasTap = isFunctionValue(resolveName("keyclick"))
    or isFunctionValue(resolveName("keypress"))
  if hasTap then
    local typed, skipped = 0, {}
    for i = 1, #text do
      local ch = string.sub(text, i, i)
      local enumVal = keyCodeEnumForChar(ch)
      local candidates = {}
      if enumVal ~= nil then table.insert(candidates, enumVal) end
      table.insert(candidates, ch)
      if ch:match("%a") then table.insert(candidates, string.upper(ch)) end
      local ok = tapKeyWithExecutor(candidates)
      if ok then typed = typed + 1 else table.insert(skipped, ch) end
    end
    if typed > 0 then
      return finish({ method = "keypress/keyclick per char", typed = typed, skipped = skipped, textLength = #text })
    end
  end

  -- 4) Clipboard + Ctrl+V paste when setclipboard is available.
  local clipFn = resolveName("setclipboard")
  if not isFunctionValue(clipFn) then
    clipFn = resolveName("syn.write_clipboard") -- documented alias of setclipboard
  end
  if isFunctionValue(clipFn) then
    local okClip = pcall(clipFn, text)
    if okClip then
      local pasted = false
      local ctrlEnum = enumKeyCodeFor("LeftControl")
      local vEnum = keyCodeEnumForChar("v")
      if vim ~= nil and isFunctionValue(safeIndex(vim, "SendKeyEvent"))
        and ctrlEnum ~= nil and vEnum ~= nil then
        local okPaste = pcall(function()
          vim:SendKeyEvent(true, ctrlEnum, false)
          vim:SendKeyEvent(true, vEnum, false)
          vim:SendKeyEvent(false, vEnum, false)
          vim:SendKeyEvent(false, ctrlEnum, false)
        end)
        pasted = okPaste
      elseif hasTap and ctrlEnum ~= nil and vEnum ~= nil then
        local okPress = pcall(resolveName("keypress"), ctrlEnum)
        if okPress then
          tapKeyWithExecutor({ vEnum, "v", "V" })
          pcall(resolveName("keyrelease"), ctrlEnum)
          pasted = true
        end
      end
      return finish({
        method = pasted and "setclipboard+Ctrl+V paste" or "setclipboard",
        copied = true, pasted = pasted, textLength = #text,
        note = pasted and nil or "text copied to clipboard; paste with Ctrl+V in the focused field",
      })
    end
  end

  error("missing capability: VirtualInputManager.SendKeyEvent, VirtualInput.SendKey, "
    .. "keyclick, keypress/keyrelease, setclipboard", 0)
end

-- Console / snapshot / wait / scan -------------------------------------

HANDLERS.console_read = function(payload)
  payload = payloadTable(payload)
  local limit = numField(payload, "limit", 100000)
  if limit < 0 then error("invalid_argument: limit must be >= 0 (got " .. tostring(limit) .. ")", 0) end
  -- `since` is a monotonic seq cursor (entries carry seq, which survives
  -- console_clear). A number (or numeric string) is used as-is; an ISO-8601
  -- timestamp is converted to the equivalent seq cursor; anything else is a
  -- typed error. Never silently returns all entries (ignored arg) or none
  -- (unparseable string).
  local sinceRaw = payload.since
  local sinceSeq = nil
  if sinceRaw ~= nil then
    local n = tonumber(sinceRaw)
    if n ~= nil then
      sinceSeq = math.floor(n)
    elseif type(sinceRaw) == "string" then
      local iso = trimString(sinceRaw)
      local norm = string.sub(iso, 1, 19)
      if string.match(norm, "^%d%d%d%d%-%d%d%-%d%dT%d%d:%d%d:%d%d$") == nil then
        error("invalid_argument: since must be a seq number or ISO-8601 timestamp (got '" .. iso .. "')", 0)
      end
      local buf = STATE.console
      local cursor = 0
      for i = 1, #buf do
        local e = buf[i]
        local et = type(e) == "table" and type(e.time) == "string" and string.sub(e.time, 1, 19) or nil
        if et ~= nil and et > norm then
          cursor = (tonumber(e.seq) or 0) - 1
          break
        end
      end
      if cursor == 0 and #buf > 0 then
        local last = buf[#buf]
        local lastT = type(last) == "table" and type(last.time) == "string" and string.sub(last.time, 1, 19) or nil
        if lastT ~= nil and lastT <= norm then cursor = tonumber(last.seq) or 0 end
      end
      sinceSeq = cursor
    else
      error("invalid_argument: since must be a seq number or ISO-8601 timestamp", 0)
    end
  end
  local buf = STATE.console
  local filtered = {}
  for i = 1, #buf do
    local e = buf[i]
    if sinceSeq == nil or (type(e) == "table" and (tonumber(e.seq) or 0) > sinceSeq) then
      filtered[#filtered + 1] = e
    end
  end
  local startIdx = 1
  if #filtered > limit then startIdx = #filtered - limit + 1 end
  local out = {}
  for i = startIdx, #filtered do
    table.insert(out, filtered[i])
  end
  local nextSeq = STATE.consoleSeq + 1
  if #out > 0 then nextSeq = (tonumber(out[#out].seq) or STATE.consoleSeq) + 1 end
  local result = { entries = out, count = #out, since = sinceSeq, nextSeq = nextSeq, totalSeq = STATE.consoleSeq }
  -- Ring eviction (cap CONSOLE_CAP) and console_clear drop seqs below the
  -- oldest buffered entry; seqs are assigned monotonically, so the dropped
  -- count is totalSeq minus what the ring still holds. Additive fields,
  -- present only when seqs were actually dropped.
  local droppedCount = (tonumber(STATE.consoleSeq) or 0) - #buf
  if droppedCount > 0 then
    result.droppedCount = droppedCount
    if #buf > 0 and type(buf[1]) == "table" then
      result.firstSeq = tonumber(buf[1].seq)
    end
  end
  return result
end

HANDLERS.console_clear = function(payload)
  local previous = #STATE.console
  STATE.console = {}
  return { cleared = true, previousCount = previous }
end

HANDLERS.snapshot_take = function(payload)
  payload = payloadTable(payload)
  if GAME == nil then
    error("missing capability: game (DataModel global not available)", 0)
  end
  -- root/maxDepth/maxChildren are the tool-schema names; path/depth/maxNodes
  -- are the legacy names. Both are accepted and the effective values echoed.
  local rootArg = payload.root
  if rootArg == nil or rootArg == "" then rootArg = payload.path end
  local snapRoot = GAME
  if rootArg ~= nil and rootArg ~= "" then snapRoot = resolveInstancePath(rootArg) end
  local depth = numField(payload, "maxDepth", numField(payload, "depth", 2))
  local maxChildren = numField(payload, "maxChildren", 10000)
  local maxNodes = numField(payload, "maxNodes", 10000)
  local tree = buildInstanceTree(snapRoot, depth, maxNodes, payload.withProps == true, maxChildren)
  tree.effectiveRoot = snapRoot == GAME and "game" or instancePath(snapRoot)
  tree.root = tree.effectiveRoot
  if type(payload.label) == "string" then tree.label = payload.label end
  return tree
end

HANDLERS.wait_for = function(payload)
  payload = payloadTable(payload)
  local timeoutMs = numField(payload, "timeoutMs", 10000)
  if timeoutMs < 0 then timeoutMs = 0 end
  local intervalMs = numField(payload, "pollIntervalMs", numField(payload, "intervalMs", 100))
  if intervalMs < 1 then intervalMs = 1 end
  if intervalMs > 5000 then intervalMs = 5000 end
  if GAME == nil then
    error("missing capability: game (DataModel global not available)", 0)
  end
 -- Accepted shapes : {predicate:"return ..."} | {code:"return ..."} |
  -- {condition:"return ..." or {path=...}} | {path:"Workspace.Camera"}.
  -- A path polls resolveInstancePath (wait until it exists); a predicate
  -- string is loadstring'd once and polled until it returns a truthy value.
  local pathArg = payload.path
  local condArg = payload.condition
  local codeArg = payload.code
  if codeArg == nil then codeArg = payload.predicate end
  if codeArg == nil and type(condArg) == "string" then codeArg = condArg end
  if codeArg == nil and type(condArg) == "table" then
    if pathArg == nil then pathArg = condArg.path end
    codeArg = condArg.code or condArg.predicate
  end
  local startedAt = osClockMs()
  if type(pathArg) == "string" and trimString(pathArg) ~= "" then
    local wantPath = trimString(pathArg)
    local lastErr = nil
    while true do
      local okP, instOrErr = pcall(resolveInstancePath, wantPath)
      if okP and isInstanceValue(instOrErr) then
        return {
          elapsedMs = math.floor(osClockMs() - startedAt),
          matched = true, mode = "path",
          path = instancePath(instOrErr),
          name = instanceName(instOrErr),
          class = instanceClass(instOrErr),
        }
      end
      lastErr = tostringSafe(instOrErr)
      local elapsed = osClockMs() - startedAt
      if elapsed >= timeoutMs then break end
      waitSeconds(math.min(intervalMs, math.max(timeoutMs - elapsed, 0)) / 1000)
    end
    error("wait_for: timeout after " .. tostring(math.floor(timeoutMs)) .. "ms waiting for path '"
      .. wantPath .. "'" .. (lastErr ~= nil and (": " .. lastErr) or ""), 0)
  end
  if type(codeArg) ~= "string" then
    error("missing payload field: predicate/code/condition/path (one expected; a predicate is a Luau string)", 0)
  end
  local loadstringFn = requireFunction("loadstring")
  local fn, loadErr = loadstringFn(codeArg)
  if not isFunctionValue(fn) then
    error("loadstring failed: " .. tostringSafe(loadErr), 0)
  end
  local lastErr = nil
  local maxIterations = math.floor(timeoutMs / intervalMs) + 2
  for _iter = 1, maxIterations do
    local res = packResults(pcall(fn))
    if res[1] then
      if res[2] then
        return {
          elapsedMs = math.floor(osClockMs() - startedAt),
          matched = true, mode = "predicate",
          value = serializeValue(res[2], 1, {}),
        }
      end
    else
      lastErr = tostringSafe(res[2])
    end
    local elapsed = osClockMs() - startedAt
    if elapsed >= timeoutMs then break end
    waitSeconds(math.min(intervalMs, math.max(timeoutMs - elapsed, 0)) / 1000)
  end
  local msg = "wait_for: timeout after " .. tostring(math.floor(timeoutMs)) .. "ms waiting for predicate"
  if lastErr ~= nil then msg = msg .. "; last predicate error: " .. lastErr end
  error(msg, 0)
end

-- mouse_move / mouse_button: split halves of click, same resolution order
-- (executor move wrappers first, then VirtualInputManager, then modern
-- CreateVirtualInput). The button tool carries no coordinates, so its
-- VirtualInput fallbacks reuse the last mouse_move position.
HANDLERS.mouse_move = function(payload)
  payload = payloadTable(payload)
  local x = tonumber(payload.x)
  local y = tonumber(payload.y)
  if x == nil then error("missing payload field: x (number expected)", 0) end
  if y == nil then error("missing payload field: y (number expected)", 0) end
  local relative = payload.relative == true
  STATE.lastMouseX, STATE.lastMouseY = x, y
  local method = nil
  if relative then
    local relFn = resolveName("mousemoverel")
    if isFunctionValue(relFn) then
      local okRel = pcall(relFn, x, y)
      if okRel then method = "mousemoverel" end
    end
    if method == nil then
      local vim = getService("VirtualInputManager")
      if vim ~= nil and isFunctionValue(safeIndex(vim, "SendMouseMoveDeltaEvent")) then
        local okDelta = pcall(function() vim:SendMouseMoveDeltaEvent(x, y) end)
        if okDelta then method = "VirtualInputManager.SendMouseMoveDeltaEvent" end
      end
    end
  else
    local absFn = resolveName("mousemoveabs")
    if isFunctionValue(absFn) then
      local okAbs = pcall(absFn, x, y)
      if okAbs then method = "mousemoveabs" end
    end
    if method == nil then
      local vim = getService("VirtualInputManager")
      if vim ~= nil and isFunctionValue(safeIndex(vim, "SendMouseMoveEvent")) then
        local okMove = pcall(function() vim:SendMouseMoveEvent(x, y, false) end)
        if okMove then method = "VirtualInputManager.SendMouseMoveEvent" end
      end
    end
    if method == nil then
      local vi = createVirtualInput()
      if vi ~= nil and isFunctionValue(safeIndex(vi, "SendMousePosition")) then
        local Vector2Global = safeIndex(GENv, "Vector2") or safeIndex(_G, "Vector2")
        if Vector2Global ~= nil then
          local okPos, pos = pcall(function() return Vector2Global.new(x, y) end)
          if okPos and pos ~= nil and pcall(function() vi:SendMousePosition(pos) end) then
            method = "VirtualInput.CreateVirtualInput/SendMousePosition"
          end
        end
      end
    end
  end
  if method == nil then
    error("missing capability: mousemoveabs, mousemoverel, VirtualInputManager.SendMouseMoveEvent, "
      .. "VirtualInputManager.SendMouseMoveDeltaEvent, UserInputService.CreateVirtualInput/SendMousePosition", 0)
  end
  return { ok = true, x = x, y = y, relative = relative, method = method }
end

HANDLERS.mouse_button = function(payload)
  payload = payloadTable(payload)
  local button = payload.button
  if button == nil then button = 1 end
  if type(button) == "number" and button ~= 1 and button ~= 2 then
    error("invalid_argument: mouse_button button must be 1 (left) or 2 (right) (got "
      .. tostringSafe(button) .. ")", 0)
  end
  local btnEnum, isRight = mouseButtonEnum(button)
  local action = payload.action
  if action == nil then action = "click" end
  if type(action) ~= "string" then
    error("invalid_argument: mouse_button action must be down|up|click", 0)
  end
  action = string.lower(action)
  if action ~= "down" and action ~= "up" and action ~= "click" then
    error("invalid_argument: mouse_button action must be down|up|click (got "
      .. tostringSafe(action) .. ")", 0)
  end
  local numLabel = isRight and "2" or "1"
  local execName = "mouse" .. numLabel .. (action == "click" and "click" or (action == "down" and "press" or "release"))
  local method = nil
  local execFn = resolveName(execName)
  if isFunctionValue(execFn) then
    local okExec = pcall(execFn)
    if okExec then method = execName end
  end
  if method == nil and action == "click" then
    local pressFn = resolveName("mouse" .. numLabel .. "press")
    local releaseFn = resolveName("mouse" .. numLabel .. "release")
    if isFunctionValue(pressFn) and isFunctionValue(releaseFn) then
      local okPress = pcall(pressFn)
      pcall(releaseFn)
      if okPress then method = "mouse" .. numLabel .. "press+mouse" .. numLabel .. "release" end
    end
  end
  if method == nil then
    local mx = tonumber(STATE.lastMouseX) or 0
    local my = tonumber(STATE.lastMouseY) or 0
    local downState = action ~= "up"
    local vim = getService("VirtualInputManager")
    if vim ~= nil and isFunctionValue(safeIndex(vim, "SendMouseButtonEvent")) then
      local okVim = pcall(function() vim:SendMouseButtonEvent(mx, my, btnEnum, downState, false) end)
      if okVim then
        if action == "click" then
          pcall(function() vim:SendMouseButtonEvent(mx, my, btnEnum, false, false) end)
        end
        method = "VirtualInputManager.SendMouseButtonEvent"
      end
    end
    if method == nil then
      local vi = createVirtualInput()
      if vi ~= nil and isFunctionValue(safeIndex(vi, "SendMouseButton")) then
        local Vector2Global = safeIndex(GENv, "Vector2") or safeIndex(_G, "Vector2")
        if Vector2Global ~= nil then
          local okPos, pos = pcall(function() return Vector2Global.new(mx, my) end)
          if okPos and pos ~= nil then
            local okVi = pcall(function()
              vi:SendMouseButton(pos, btnEnum, downState, 1)
              if action == "click" then vi:SendMouseButton(pos, btnEnum, false, 1) end
            end)
            if okVi then method = "VirtualInput.CreateVirtualInput/SendMouseButton" end
          end
        end
      end
    end
  end
  if method == nil then
    error("missing capability: mouse1press, mouse2press, mouse1click, mouse2click, "
      .. "VirtualInputManager.SendMouseButtonEvent, UserInputService.CreateVirtualInput/SendMouseButton", 0)
  end
  return {
    ok = true, button = isRight and 2 or 1,
    buttonLabel = isRight and "right" or "left",
    action = action, method = method,
  }
end
end)()

----------------------------------------------------------------------
-- Round2 gated jobs (fpscap / thread identity / actors / metatable
-- read-only / hidden props / signal extras / teleport queue / script
-- provenance / status pill). Every handler is typeof-gated via
-- resolveName + isFunctionValue (typeofSafe == "function"), pcall-wrapped,
-- and names the missing executor function in its structured error.
-- Presence names follow executorPresence
-- (getfpscap/setfpscap, getthreadidentity/setthreadidentity, getactors/
-- checkparallel, getrawmetatable/isreadonly, gethiddenproperty/
-- sethiddenproperty/isscriptable/setscriptable, getsignalarguments/
-- setconnectionenabled/replicatesignal, getteleportqueue/clearteleportqueue
-- and clear_teleport_queue, getcallingscript/getscriptfromthread).
----------------------------------------------------------------------

local ROUND2_CAP = 50

local function round2CapNum(payload, key, default, cap)
  local v = math.floor(numField(payload, key, default))
  if v < 1 then v = 1 end
  if v > cap then v = cap end
  return v
end

local function round2GatedFn(name)
  local fn = resolveName(name)
  if typeofSafe(fn) ~= "function" and not isFunctionValue(fn) then
    error("missing capability: " .. name .. " (executor does not provide it)", 0)
  end
  return fn
end

local function round2OptionalFn(name)
  local fn = resolveName(name)
  if typeofSafe(fn) == "function" or isFunctionValue(fn) then return fn end
  return nil
end

-- fpscap ---------------------------------------------------------------

HANDLERS.fpscap_get = function(payload)
  local fn = round2GatedFn("getfpscap")
  local ok, v = pcall(fn)
  if not ok then error("getfpscap failed: " .. tostringSafe(v), 0) end
  return { fpsCap = tonumber(v) }
end

HANDLERS.fpscap_set = function(payload)
  local p = payloadTable(payload)
  local value = tonumber(p.value)
  if value == nil then error("fpscap_set requires numeric payload.value", 0) end
  local fn = round2GatedFn("setfpscap")
  local ok, err = pcall(fn, value)
  if not ok then error("setfpscap failed: " .. tostringSafe(err), 0) end
  return { fpsCap = value }
end

-- thread identity -------------------------------------------------------
-- RISK: setthreadidentity changes the calling thread's identity; raising it
-- can alter what the game/executor permits and lowering it can break later
-- privileged calls. Only invoked when the bridge explicitly sends this job.

HANDLERS.thread_identity_get = function(payload)
  local fn = round2GatedFn("getthreadidentity")
  local ok, v = pcall(fn)
  if not ok then error("getthreadidentity failed: " .. tostringSafe(v), 0) end
  return { identity = tonumber(v) }
end

HANDLERS.thread_identity_set = function(payload)
  local p = payloadTable(payload)
  local value = tonumber(p.value)
  if value == nil then error("thread_identity_set requires numeric payload.value", 0) end
  local fn = round2GatedFn("setthreadidentity")
  local ok, err = pcall(fn, value)
  if not ok then error("setthreadidentity failed: " .. tostringSafe(err), 0) end
  return { identity = value }
end

-- actors ----------------------------------------------------------------

HANDLERS.actors_list = function(payload)
  local p = payloadTable(payload)
  local cap = round2CapNum(p, "limit", ROUND2_CAP, 200)
  local fn = round2GatedFn("getactors")
  local ok, list = pcall(fn)
  if not ok then error("getactors failed: " .. tostringSafe(list), 0) end
  local out = { actors = {}, checkparallel = round2OptionalFn("checkparallel") ~= nil }
  if type(list) ~= "table" then return out end
  local n = math.min(#list, cap)
  for i = 1, n do
    local actor = list[i]
    local entry = {}
    if actor ~= nil then
      local okName, nm = pcall(function() return actor.Name end)
      if okName and type(nm) == "string" then entry.name = nm end
      -- ThreadCount-style field when the actor exposes it; safe fields only.
      local okTc, tc = pcall(function() return actor.ThreadCount end)
      if okTc and type(tc) == "number" then entry.threadCount = tc end
      entry.className = instanceClass(actor)
    end
    out.actors[i] = entry
  end
  out.count = #list
  out.truncated = #list > cap
  return out
end

-- metatable inspect (READ-ONLY) -----------------------------------------
-- This handler only reads: getrawmetatable + isreadonly probes. It never
-- mutates metatables (no raw-metatable assignment, no readonly toggling).

HANDLERS.metatable_inspect = function(payload)
  local p = payloadTable(payload)
  local targetKind = strField(p, "target", "instance")
  local target = nil
  if targetKind == "table" then
    target = {}
  else
    local path = p.path
    if type(path) ~= "string" or trimString(path) == "" then
      error("metatable_inspect requires payload.path (instance path) or target='table'", 0)
    end
    target = resolveInstancePath(path)
  end
  local fn = round2GatedFn("getrawmetatable")
  local ok, mt = pcall(fn, target)
  if not ok then error("getrawmetatable failed: " .. tostringSafe(mt), 0) end
  if type(mt) ~= "table" then
    return { hasMetatable = false, readonly = false, indexType = "nil", keys = {} }
  end
  local readonly = false
  local roFn = round2OptionalFn("isreadonly")
  if roFn ~= nil then
    local okRo, ro = pcall(roFn, mt)
    if okRo then readonly = ro == true end
  end
  local keys = {}
  local cap = round2CapNum(p, "limit", ROUND2_CAP, 200)
  for k in pairs(mt) do
    if #keys >= cap then break end
    if type(k) == "string" then table.insert(keys, k) end
  end
  table.sort(keys)
  local indexType = nil
  local okIdx, idx = pcall(function() return mt.__index end)
  if okIdx then indexType = typeofSafe(idx) end
  return {
    hasMetatable = true,
    readonly = readonly,
    indexType = indexType,
    __indexType = indexType,
    keys = keys,
    keysCapped = keys,
  }
end

-- hidden properties -------------------------------------------------------
-- Writes (sethiddenproperty) happen ONLY when payload.setHidden == true is
-- explicitly sent; otherwise this job is read-only.

HANDLERS.hidden_props = function(payload)
  local p = payloadTable(payload)
  local path = p.path
  if type(path) ~= "string" or trimString(path) == "" then
    error("hidden_props requires payload.path", 0)
  end
  local inst = resolveInstancePath(path)
  local props = p.properties
  if type(props) ~= "table" or #props == 0 then
    error("hidden_props requires payload.properties array", 0)
  end
  local getFn = round2GatedFn("gethiddenproperty")
  local isScriptableFn = round2OptionalFn("isscriptable")
  local setFn = nil
  local doSet = p.setHidden == true
  if doSet then setFn = round2OptionalFn("sethiddenproperty") end
  local out = {}
  local cap = round2CapNum(p, "limit", ROUND2_CAP, 200)
  local n = math.min(#props, cap)
  for i = 1, n do
    local propName = props[i]
    local entry = { property = tostringSafe(propName) }
    if type(propName) == "string" then
      local okGet, val = pcall(getFn, inst, propName)
      if okGet then
        entry.value = serializeValue(val, 1, {})
      else
        entry.error = tostringSafe(val)
      end
      if isScriptableFn ~= nil then
        local okS, sv = pcall(isScriptableFn, inst, propName)
        if okS then entry.scriptable = sv == true end
      end
      if doSet then
        if setFn ~= nil and p.values ~= nil and type(p.values) == "table" then
          local okSet, serr = pcall(setFn, inst, propName, p.values[propName])
          entry.setAttempted = true
          if not okSet then entry.setError = tostringSafe(serr) end
        else
          entry.setSkipped = "sethiddenproperty unavailable or payload.values missing"
        end
      end
    end
    out[i] = entry
  end
  return { path = path, properties = out, setHidden = doSet }
end

-- signal extras -----------------------------------------------------------
-- Research names are ambiguous across executors: getsignalarguments /
-- setconnectionenabled / replicatesignal are probed by exact name and the
-- signal itself is resolved with a pcall'd inst[signalName] index. Missing
-- pieces return structured skipped reasons, never a crash.

local function round2ResolveSignal(p)
  local path = p.path
  local signalName = p.signalName
  if type(signalName) ~= "string" or signalName == "" then
    error("signal_extras requires payload.signalName", 0)
  end
  if type(path) ~= "string" or trimString(path) == "" then
    error("signal_extras requires payload.path", 0)
  end
  local inst = resolveInstancePath(path)
  local ok, sig = pcall(function() return inst[signalName] end)
  if not ok or sig == nil then
    error("signal_extras could not resolve signal '" .. signalName .. "' on " .. path
      .. ": " .. tostringSafe(sig), 0)
  end
  return inst, sig, path, signalName
end

HANDLERS.signal_extras = function(payload)
  local p = payloadTable(payload)
  local inst, sig, path, signalName = round2ResolveSignal(p)
  local out = { path = path, signalName = signalName, signalType = typeofSafe(sig) }
  local argsFn = round2OptionalFn("getsignalarguments")
  if argsFn ~= nil then
    local ok, args = pcall(argsFn, sig)
    if ok then
      out.arguments = serializeValue(args, 1, {})
    else
      out.argumentsError = tostringSafe(args)
    end
  else
    out.argumentsSkipped = "missing capability: getsignalarguments"
  end
  out.replicatesignal = round2OptionalFn("replicatesignal") ~= nil
  -- A-L3: without an explicit enabled toggle this call is metadata-only:
  -- the signal is neither fired nor replicated here.
  out.mode = p.enabled ~= nil and "metadata+enabled-toggle" or "metadata-only"
  if p.enabled == nil then
    out.note = "metadata only: signal not fired or replicated by this call (pass enabled to toggle a connection)"
  end
  if p.enabled ~= nil then
    local enFn = round2OptionalFn("setconnectionenabled")
    if enFn ~= nil then
      local connIndex = tonumber(p.connectionIndex) or 1
      -- Executor arg shapes vary: try (signal, enabled, index) first, then
      -- (signal, index, enabled). Never fabricate a dummy connection here.
      local okSet, serr = pcall(enFn, sig, p.enabled == true, connIndex)
      if not okSet then
        okSet, serr = pcall(enFn, sig, connIndex, p.enabled == true)
      end
      if okSet then out.enabled = p.enabled == true else out.enabledError = tostringSafe(serr) end
    else
      out.enabledSkipped = "missing capability: setconnectionenabled"
    end
  end
  return out
end

-- teleport queue ----------------------------------------------------------

local function round2SerializeList(list, cap)
  local out = {}
  if type(list) ~= "table" then return out, false end
  local n = math.min(#list, cap)
  for i = 1, n do out[i] = serializeValue(list[i], 1, {}) end
  return out, #list > cap
end

-- Shadow teleport queue: most executors expose queue_on_teleport (write)
-- but no getter. At load we wrap the write function once (hookfunction,
-- when available) and mirror queued scripts into a getgenv shadow list so
-- teleport_queue_read can answer for everything queued since this loader
-- loaded. Native getteleportqueue, when present, always wins. Entries
-- queued BEFORE the loader loaded are not visible (stated in results).
local TP_SHADOW_KEY = "__ROBLOX_MCP_TPQUEUE_SHADOW__"

local function tpShadowStore()
  local st = safeIndex(GENv, TP_SHADOW_KEY)
  if type(st) ~= "table" then
    st = { entries = {}, wrapped = false }
    setGlobalValue(TP_SHADOW_KEY, st)
  end
  if type(st.entries) ~= "table" then st.entries = {} end
  return st
end

local function installTeleportQueueShadow()
  local st = tpShadowStore()
  if st.wrapped then return end
  local qfn = round2OptionalFn("queue_on_teleport") or round2OptionalFn("queueonteleport")
  local hookFn = round2OptionalFn("hookfunction")
  if qfn == nil or hookFn == nil then return end
  local orig
  local ok = pcall(function()
    orig = hookFn(qfn, function(...)
      local first = select(1, ...)
      pcall(function()
        local code = type(first) == "string" and first or tostringSafe(first)
        if #code > 300 then code = string.sub(code, 1, 300) end
        st.entries[#st.entries + 1] = { code = code, at = os.time() }
      end)
      return orig(...)
    end)
  end)
  if ok and isFunctionValue(orig) then
    st.wrapped = true
    LC.registerHook("hookfunction", "teleport_queue_shadow")
  end
end

HANDLERS.teleport_queue_read = function(payload)
  local p = payloadTable(payload)
  local cap = round2CapNum(p, "limit", ROUND2_CAP, 500)
  local native = round2OptionalFn("getteleportqueue")
  if native ~= nil then
    local ok, list = pcall(native)
    if not ok then error("getteleportqueue failed: " .. tostringSafe(list), 0) end
    local items, truncated = round2SerializeList(list, cap)
    local count = type(list) == "table" and #list or 0
    return { queue = items, items = items, count = count, truncated = truncated, source = "native", nativeAvailable = true }
  end
  local st = tpShadowStore()
  local items, truncated = round2SerializeList(st.entries, cap)
  return {
    queue = items, items = items, count = #st.entries, truncated = truncated,
    source = "shadow", nativeAvailable = false, shadowWrapped = st.wrapped == true,
    caveat = "getteleportqueue unavailable on this executor; showing entries queued since loader load via hook-wrapped queue_on_teleport mirror",
  }
end

HANDLERS.teleport_queue_clear = function(payload)
  -- Whichever spelling the executor provides (research lists both).
  local fn = round2OptionalFn("clearteleportqueue")
  local usedName = "clearteleportqueue"
  if fn == nil then
    fn = round2OptionalFn("clear_teleport_queue")
    usedName = "clear_teleport_queue"
  end
  local st = tpShadowStore()
  local shadowCleared = #st.entries
  if fn == nil and not st.wrapped
    and round2OptionalFn("queue_on_teleport") == nil
    and round2OptionalFn("queueonteleport") == nil then
    error("missing capability: clearteleportqueue/clear_teleport_queue (neither provided)", 0)
  end
  local via = "none"
  if fn ~= nil then
    local ok, err = pcall(fn)
    if not ok then error(usedName .. " failed: " .. tostringSafe(err), 0) end
    via = usedName
  end
  st.entries = {}
  -- A-P4/B1: never claim the real queue is known-cleared when no native
  -- clear ran. `cleared` stays true only for the shadow mirror we own;
  -- clearedKnown/source say which queue actually existed to clear.
  local nativeCleared = fn ~= nil
  return {
    cleared = true, via = via, shadowCleared = shadowCleared,
    clearedKnown = nativeCleared,
    source = nativeCleared and "native" or "shadow",
    nativeAvailable = nativeCleared,
    shadowWrapped = st.wrapped == true,
    caveat = nativeCleared and nil
      or "no native clearteleportqueue/clear_teleport_queue on this executor; only the loader-startup mirror was cleared - entries queued before load or via other paths are unknown",
  }
end

-- script provenance ---------------------------------------------------------
-- Honest best-effort: getcallingscript may return nil outside a call/hook
-- context, and getscriptfromthread needs a thread. Both are reported as-is.

-- The script inventory (getscripts / descendant walk) behind
-- script_provenance is expensive and barely changes between calls. One
-- snapshot, 30s TTL, refresh:true forces a rescan (an explicit refresh never
-- returns the stale entry).
local SCRIPT_INVENTORY_TTL_MS = 30000
local SCRIPT_INVENTORY_CACHE = newSnapshotCache(1)

HANDLERS.script_provenance = function(payload)
  payload = payloadTable(payload)
  local out = { callingScriptAvailable = false, scriptFromThreadAvailable = false }
  local csFn = round2OptionalFn("getcallingscript")
  if csFn ~= nil then
    out.callingScriptAvailable = true
    local ok, scr = pcall(csFn)
    if ok and scr ~= nil then
      out.callingScript = serializeValue(scr, 1, {})
    else
      out.callingScript = nil
      if not ok then out.callingScriptError = tostringSafe(scr) end
    end
  else
    out.callingScriptSkipped = "missing capability: getcallingscript"
  end
  local sftFn = round2OptionalFn("getscriptfromthread")
  if sftFn ~= nil then
    out.scriptFromThreadAvailable = true
    local okThread, th = pcall(function() return coroutine.running() end)
    if okThread and th ~= nil then
      local ok, scr = pcall(sftFn, th)
      if ok and scr ~= nil then
        out.scriptFromThread = serializeValue(scr, 1, {})
      else
        out.scriptFromThread = nil
        if not ok then out.scriptFromThreadError = tostringSafe(scr) end
      end
    else
      out.scriptFromThreadError = "coroutine.running() unavailable"
    end
  else
    out.scriptFromThreadSkipped = "missing capability: getscriptfromthread"
  end
  -- Script inventory with a warm cache: additive count + cache
  -- state; a scan failure never fails the provenance response.
  local invNow = osClockMs()
  local invRefresh = payload.refresh == true
  local invEntry = nil
  if not invRefresh then
    invEntry = snapshotCacheGet(SCRIPT_INVENTORY_CACHE, "scripts", SCRIPT_INVENTORY_TTL_MS, invNow)
  end
  local invCached = invEntry ~= nil
  if invEntry == nil then
    local okInv, insts = pcall(collectScriptInstances)
    if okInv and type(insts) == "table" then
      invEntry = snapshotCachePut(SCRIPT_INVENTORY_CACHE, "scripts", { count = #insts }, invNow)
    else
      out.inventoryError = tostringSafe(insts)
    end
  end
  if invEntry ~= nil then
    out.inventory = {
      count = invEntry.count,
      cached = invCached,
      snapshotId = invEntry.snapshotId,
      ttlMs = SCRIPT_INVENTORY_TTL_MS,
      cap = 1,
    }
    if invCached then out.inventory.ageMs = invEntry.ageMs or 0 end
  end
  out.inventoryCached = invCached
  out.refresh = invRefresh
  return out
end

-- status pill ---------------------------------------------------------------
-- Visible "RobloxMCPStatus" ScreenGui pill in PlayerGui. Tracked in
-- STATE.statusPillGui; destroyed on show=false, on shutdown, and when a
-- reload takeover deactivates this instance (see takeover block above).

local function destroyStatusPill()
  local gui = STATE.statusPillGui
  STATE.statusPillGui = nil
  if gui ~= nil then
    pcall(function() gui:Destroy() end)
  end
end

HANDLERS.status_pill = function(payload)
  local p = payloadTable(payload)
  local show = p.show
  if show == nil then show = true end
  if show == false then
    destroyStatusPill()
    return { shown = false, guiName = "RobloxMCPStatus" }
  end
  local text = strField(p, "text", "Roblox MCP live")
  -- Prefer CoreGui via gethui(): survives character respawns (PlayerGui
  -- runtime guis can be wiped by game respawn handling). Fall back to
  -- PlayerGui when gethui is unavailable.
  local parentGui = nil
  local parentKind = nil
  do
    local gethuiFn = safeIndex(GENv, "gethui") or safeIndex(_G, "gethui")
    if isFunctionValue(gethuiFn) then
      local okHui, hui = pcall(gethuiFn)
      if okHui and hui ~= nil then parentGui = hui; parentKind = "CoreGui" end
    end
  end
  if parentGui == nil then
    local players = getService("Players")
    if players == nil then error("missing capability: Players service (PlayerGui unavailable)", 0) end
    local okGui, pg = pcall(function()
      local lp = players.LocalPlayer
      return lp.PlayerGui
    end)
    if not okGui or pg == nil then
      error("status_pill: PlayerGui access failed (LocalPlayer.PlayerGui): " .. tostringSafe(pg), 0)
    end
    parentGui = pg
    parentKind = "PlayerGui"
  end
  local playerGui = parentGui
  -- Reuse an existing pill if present instead of stacking duplicates.
  local existingGui = nil
  local okFind, found = pcall(function() return parentGui:FindFirstChild("RobloxMCPStatus") end)
  if okFind then existingGui = found end
  if existingGui ~= nil then
    STATE.statusPillGui = existingGui
  else
    local okCreate, gui = pcall(function() return Instance.new("ScreenGui") end)
    if not okCreate or gui == nil then error("status_pill: ScreenGui create failed: " .. tostringSafe(gui), 0) end
    pcall(function() gui.Name = "RobloxMCPStatus" end)
    pcall(function() gui.ResetOnSpawn = false end)
    local okLabel, label = pcall(function() return Instance.new("TextLabel") end)
    if okLabel and label ~= nil then
      pcall(function() label.Name = "RobloxMCPStatusLabel" end)
      pcall(function() label.Text = tostringSafe(text) end)
      pcall(function() label.Size = UDim2.new(0, 220, 0, 36) end)
      pcall(function() label.Position = UDim2.new(0, 12, 0, 12) end)
      pcall(function() label.BackgroundTransparency = 0.25 end)
      pcall(function() label.TextScaled = true end)
      pcall(function() label.Parent = gui end)
    end
    local okParent = pcall(function() gui.Parent = parentGui end)
    if not okParent then error("status_pill: parenting ScreenGui to " .. tostringSafe(parentKind) .. " failed", 0) end
    STATE.statusPillGui = gui
  end
  return { shown = true, guiName = "RobloxMCPStatus", text = text, parentKind = parentKind }
end

HANDLERS.scan = function(payload)
  return scanAndPost()
end

-- Graceful shutdown: stop accepting jobs, drop queued-not-started jobs without
-- a result, and let in-flight workers finish + POST (drain, bounded by
-- DRAIN_GRACE_SECONDS). This job runs on its own worker thread and still POSTs
-- /result after the handler returns, so the bridge's shutdown promise resolves;
-- the pollLoop then sees active=false at the top of its next iteration and exits.
HANDLERS.shutdown = function(payload)
  STATE.active = false
  -- A-C1/B7: clear pollRunning here AND at pollLoop exit (below). Leaving it
  -- true made a shut-down loader look still-polling on live inspection.
  STATE.pollRunning = false
  STATE.draining = true
  -- A-C2/B6: best-effort hook restoration on shutdown, restorefunction only
  -- when present in the live environment (resolveName typeof gate). The
  -- flow store lives in GENv under the same key flow_stop uses; the spy
  -- state is the shared getRemoteSpy() table. Failures stay pass-through
  -- and are reported, never claimed restored. Polyfills are shared executor
  -- environment additions and are intentionally left installed (reported
  -- as such below, not silently implied restored).
  local hookRestored = { flow = false, remoteSpy = false }
  do
    local rf = resolveName("restorefunction")
    local flowStore = safeIndex(GENv, "__ROBLOX_MCP_FLOW__")
    if type(flowStore) == "table" then
      flowStore.recording = false
      if isFunctionValue(rf) and isFunctionValue(flowStore.orig) then
        local okRf = pcall(rf, flowStore.orig)
        if okRf then hookRestored.flow = true end
      end
    end
    local spy = getRemoteSpy()
    if spy ~= nil then
      spy.active = false
      if spy.hooked == true and isFunctionValue(rf) and isFunctionValue(spy.original) then
        local okRf2 = pcall(rf, spy.original)
        if okRf2 then
          hookRestored.remoteSpy = true
          spy.hooked = false
          spy.original = nil
        end
      end
    end
  end
  -- Deactivation also drops the shadow taps right away (the callbacks would
  -- otherwise self-disconnect on their next event via the STATE.active guard).
  pcall(shadowStopAll)
  -- Round2: the status pill must not outlive shutdown.
  pcall(destroyStatusPill)
  restoreConsoleIfOurs()
  local discarded = discardQueuedJobs("shutdown")
  startDrainWatchdog()
  return {
    shutdown = true, queuedDiscarded = discarded, inflight = STATE.inflight,
    pollRunning = false,
    hooksRestored = hookRestored,
    polyfillsRestored = false,
    note = "hooks restored only via restorefunction when available (see hooksRestored); polyfills left installed in the shared executor environment",
  }
end

-- Game info / teleport / server hop / remote spy poll fallback ---------

-- game_info: read-only game + player + camera summary. Every field is
-- pcall-read and optional: a field that cannot be read is left out
-- (JSON null/absent) instead of failing the whole job.
HANDLERS.game_info = function(payload)
  if GAME == nil then
    error("missing capability: game (DataModel global not available)", 0)
  end
  local info = {}

  local okPlace, placeId = pcall(function() return GAME.PlaceId end)
  if okPlace and type(placeId) == "number" then info.placeId = placeId end
  local okGame, gameId = pcall(function() return GAME.GameId end)
  if okGame and type(gameId) == "number" then info.gameId = gameId end
  local okJob, jobId = pcall(function() return GAME.JobId end)
  if okJob and type(jobId) == "string" then info.jobId = jobId end

  local players = getService("Players")
  if players ~= nil then
    local okCount, list = pcall(function() return players:GetPlayers() end)
    if okCount and type(list) == "table" then info.playerCount = #list end
    local okMax, maxPlayers = pcall(function() return players.MaxPlayers end)
    if okMax and type(maxPlayers) == "number" then info.maxPlayers = maxPlayers end
    local okLp, lp = pcall(function() return players.LocalPlayer end)
    if okLp and lp ~= nil then
      local okName, pname = pcall(function() return lp.Name end)
      if okName and type(pname) == "string" then info.playerName = pname end
      local okUid, uid = pcall(function() return lp.UserId end)
      if okUid and type(uid) == "number" then info.userId = uid end
    end
  end

  local cameraInfo = nil
  local okCam, cam = pcall(function()
    local ws = GAME:GetService("Workspace")
    return ws.CurrentCamera
  end)
  if okCam and cam ~= nil then
    cameraInfo = {}
    local okCf, cf = pcall(function() return cam.CFrame end)
    if okCf and cf ~= nil then
      cameraInfo.cframe = serializeValue(cf, 1, {})
      local okPos, pos = pcall(function() return cf.Position end)
      if okPos and pos ~= nil then
        cameraInfo.position = serializeValue(pos, 1, {})
      end
      -- Axes additively, so a caller can project without round-tripping the
      -- camera through executor_execute first (world_to_screen default).
      local okLook, look = pcall(function() return cf.LookVector end)
      if okLook and look ~= nil then cameraInfo.lookVector = serializeValue(look, 1, {}) end
      local okRight, right = pcall(function() return cf.RightVector end)
      if okRight and right ~= nil then cameraInfo.rightVector = serializeValue(right, 1, {}) end
      local okUp, up = pcall(function() return cf.UpVector end)
      if okUp and up ~= nil then cameraInfo.upVector = serializeValue(up, 1, {}) end
    end
    local okVp, vp = pcall(function() return cam.ViewportSize end)
    if okVp and vp ~= nil then
      local vx = safeIndex(vp, "X")
      local vy = safeIndex(vp, "Y")
      if type(vx) == "number" and type(vy) == "number" then
        cameraInfo.viewport = { w = vx, h = vy, width = vx, height = vy }
      end
    end
    local okFov, fov = pcall(function() return cam.FieldOfView end)
    if okFov and type(fov) == "number" then
      cameraInfo.fieldOfView = fov
      cameraInfo.fovY = fov
    end
    local okCamName, camName = pcall(function() return cam.Name end)
    if okCamName and type(camName) == "string" then cameraInfo.name = camName end
    cameraInfo.class = instanceClass(cam)
  end
  info.camera = cameraInfo

  return info
end

-- Teleport helpers (TeleportService). These calls yield; a successful
-- teleport usually disconnects the client, so dispatchJob's POST /result
-- may never arrive for a successful call - the bridge job then times out,
-- which is expected. Every call is pcall-wrapped so failures come back as
-- a structured result instead of killing the loader.
local function newTeleportOptions()
  local InstanceCtor = safeIndex(GENv, "Instance") or safeIndex(_G, "Instance")
  if InstanceCtor == nil then return nil end
  local ok, obj = pcall(function() return InstanceCtor.new("TeleportOptions") end)
  if ok and obj ~= nil then return obj end
  return nil
end

local function teleportTarget()
  local service = getService("TeleportService")
  if service == nil then return nil, nil end
  local players = getService("Players")
  local player = nil
  if players ~= nil then
    local ok, lp = pcall(function() return players.LocalPlayer end)
    if ok and lp ~= nil then player = lp end
  end
  return service, player
end

local function validatePlaceId(payload)
  local placeId = tonumber(payload.placeId)
  if placeId == nil or placeId <= 0 or placeId == math.huge then
    error("missing payload field: placeId (positive number expected)", 0)
  end
  return math.floor(placeId)
end

-- teleport_to_place: TeleportAsync(placeId, {LocalPlayer}, TeleportOptions?)
-- with a TeleportOptions.SetLaunchData only when launchData is given; falls
-- back to TeleportService:Teleport(placeId, LocalPlayer) on failure.
HANDLERS.teleport_to_place = function(payload)
  if GAME == nil then
    error("missing capability: game (DataModel global not available)", 0)
  end
  local placeId = validatePlaceId(payload)
  local service, player = teleportTarget()
  if service == nil or player == nil then
    return {
      teleporting = false, placeId = placeId, ok = false,
      error = "missing capability: TeleportService or LocalPlayer not available",
    }
  end

  local launchData = payload.launchData
  local hasLaunchData = type(launchData) == "string" and launchData ~= ""
  local options = nil
  if hasLaunchData then
    local opts = newTeleportOptions()
    if opts ~= nil then
      local okSet = pcall(function() opts:SetLaunchData(launchData) end)
      if okSet then options = opts end
    end
  end

  local attempts = {}
  local teleportAsync = safeIndex(service, "TeleportAsync")
  if isFunctionValue(teleportAsync) then
    local ok, err
    if options ~= nil then
      ok, err = pcall(function() return service:TeleportAsync(placeId, { player }, options) end)
    else
      ok, err = pcall(function() return service:TeleportAsync(placeId, { player }) end)
    end
    if ok then
      return {
        teleporting = true, placeId = placeId, method = "TeleportAsync",
        launchData = options ~= nil and true or nil,
      }
    end
    table.insert(attempts, "TeleportAsync: " .. tostringSafe(err))
  else
    table.insert(attempts, "TeleportAsync: not available")
  end

  local teleport = safeIndex(service, "Teleport")
  if isFunctionValue(teleport) then
    local ok, err = pcall(function() return service:Teleport(placeId, player) end)
    if ok then
      return {
        teleporting = true, placeId = placeId, method = "Teleport", fallback = true,
        note = hasLaunchData and "Teleport fallback ignores launchData" or nil,
      }
    end
    table.insert(attempts, "Teleport: " .. tostringSafe(err))
  else
    table.insert(attempts, "Teleport: not available")
  end

  return {
    teleporting = false, placeId = placeId, ok = false,
    error = "teleport failed: " .. table.concat(attempts, "; "),
    attempts = attempts,
  }
end

-- server_hop: pin the TeleportOptions to jobId via SetServerInstanceId when
-- the method exists (pcall + type-checked), then TeleportAsync(placeId,
-- {LocalPlayer}, opts). Without a pinned option TeleportAsync would land on
-- a random server, so skip it and fall back to
-- TeleportToPlaceInstance(placeId, jobId, LocalPlayer).
HANDLERS.server_hop = function(payload)
  if GAME == nil then
    error("missing capability: game (DataModel global not available)", 0)
  end
  local placeId = validatePlaceId(payload)
  local rawJobId = payload.jobId
  if type(rawJobId) ~= "string" or trimString(rawJobId) == "" then
    error("missing payload field: jobId (non-empty string expected)", 0)
  end
  local jobId = trimString(rawJobId)
  local service, player = teleportTarget()
  if service == nil or player == nil then
    return {
      teleporting = false, placeId = placeId, jobId = jobId, ok = false,
      error = "missing capability: TeleportService or LocalPlayer not available",
    }
  end

  local attempts = {}
  local options = nil
  local optionsNote = nil
  local opts = newTeleportOptions()
  if opts == nil then
    optionsNote = "TeleportOptions unavailable"
  else
    local setServerInstanceId = safeIndex(opts, "SetServerInstanceId")
    if isFunctionValue(setServerInstanceId) then
      local okSet, setErr = pcall(function() opts:SetServerInstanceId(jobId) end)
      if okSet then
        options = opts
      else
        optionsNote = "SetServerInstanceId failed: " .. tostringSafe(setErr)
      end
    else
      optionsNote = "SetServerInstanceId not available on TeleportOptions"
    end
  end

  local teleportAsync = safeIndex(service, "TeleportAsync")
  if isFunctionValue(teleportAsync) and options ~= nil then
    local ok, err = pcall(function() return service:TeleportAsync(placeId, { player }, options) end)
    if ok then
      return {
        teleporting = true, placeId = placeId, jobId = jobId,
        method = "TeleportAsync+SetServerInstanceId", serverInstancePinned = true,
      }
    end
    table.insert(attempts, "TeleportAsync: " .. tostringSafe(err))
  elseif not isFunctionValue(teleportAsync) then
    table.insert(attempts, "TeleportAsync: not available")
  else
    table.insert(attempts, "TeleportAsync: skipped (" .. tostringSafe(optionsNote) .. ")")
  end

  local toInstance = safeIndex(service, "TeleportToPlaceInstance")
  if isFunctionValue(toInstance) then
    local ok, err = pcall(function() return service:TeleportToPlaceInstance(placeId, jobId, player) end)
    if ok then
      return {
        teleporting = true, placeId = placeId, jobId = jobId,
        method = "TeleportToPlaceInstance", fallback = true, serverInstancePinned = true,
      }
    end
    table.insert(attempts, "TeleportToPlaceInstance: " .. tostringSafe(err))
  else
    table.insert(attempts, "TeleportToPlaceInstance: not available")
  end

  return {
    teleporting = false, placeId = placeId, jobId = jobId, ok = false,
    error = "server hop failed: " .. table.concat(attempts, "; "),
    attempts = attempts,
  }
end

-- remote_spy_poll: executor-gap fallback when no metamethod hook is
-- available. HONEST: this installs NO hooks and never attempts to. It only
-- samples the instance tree over a short bounded window (RemoteEvent /
-- RemoteFunction counts + a cheap tree signature) so the host can infer
-- activity by diffing samples. Bounded and pcall-isolated.
local function hashStringCheap(s)
  local h = 5381
  for i = 1, #s do
    h = (h * 33 + string.byte(s, i)) % 2147483647
  end
  return string.format("%08x", h)
end

local function spyPollSample(elapsedMs)
  local sample = {
    t = elapsedMs, remoteCount = 0, descendantCount = 0,
    sig = "ev=0|fn=0|rem=0|desc=0|h=00000000",
  }
  local okD, descs = pcall(function() return GAME:GetDescendants() end)
  if not okD or type(descs) ~= "table" then return sample end
  local descendantCount = #descs
  local eventCount, functionCount = 0, 0
  local selected = {}
  local selectedCount = 0
  for i = 1, descendantCount do
    local inst = descs[i]
    local cl = instanceClass(inst)
    if cl == "RemoteEvent" or cl == "UnreliableRemoteEvent" or cl == "RemoteFunction" then
      if cl == "RemoteFunction" then
        functionCount = functionCount + 1
      else
        eventCount = eventCount + 1
      end
      if selectedCount < 64 then
        selectedCount = selectedCount + 1
        local okP, p = pcall(instancePath, inst)
        if okP and type(p) == "string" then
          selected[selectedCount] = p
        else
          selected[selectedCount] = cl
        end
      end
    end
  end
  local remoteCount = eventCount + functionCount
  local hashInput = table.concat(selected, "|") .. "|desc=" .. tostring(descendantCount)
  local sig = string.format("ev=%d|fn=%d|rem=%d|desc=%d|h=%s",
    eventCount, functionCount, remoteCount, descendantCount, hashStringCheap(hashInput))
  return { t = elapsedMs, remoteCount = remoteCount, descendantCount = descendantCount, sig = sig }
end

HANDLERS.remote_spy_poll = function(payload)
  if GAME == nil then
    error("missing capability: game (DataModel global not available)", 0)
  end
  -- One consistent hook/active story across remote_spy_start, remote_events
  -- and this poll: never "hooked/active" in one call and "no hooks installed"
  -- in the next. This handler still installs NOTHING - it only reports state.
  local spy = getRemoteSpy()
  local hooks = false
  if spy.hooked == true then hooks = true end
  local spyActive = spy.active == true
  local windowMs = numField(payload, "windowMs", 3000)
  if windowMs ~= windowMs then windowMs = 3000 end
  if windowMs < 0 then windowMs = 0 end
  if windowMs > 30000 then windowMs = 30000 end
  local intervalMs = numField(payload, "intervalMs", 250)
  if intervalMs ~= intervalMs then intervalMs = 250 end
  if intervalMs < 25 then intervalMs = 25 end
  if intervalMs > 5000 then intervalMs = 5000 end
  local maxSamples = math.floor(numField(payload, "maxSamples", 20))
  if maxSamples ~= maxSamples then maxSamples = 20 end
  if maxSamples < 1 then maxSamples = 1 end
  if maxSamples > 100 then maxSamples = 100 end

  local samples = {}
  local startedAt = osClockMs()
  local maxIterations = math.floor(windowMs / intervalMs) + 2
  if maxIterations < 1 then maxIterations = 1 end
  if maxIterations > maxSamples then maxIterations = maxSamples end
  for _iter = 1, maxIterations do
    local elapsed = osClockMs() - startedAt
    if elapsed < 0 then elapsed = 0 end
    local elapsedInt = math.floor(elapsed)
    local okS, sample = pcall(spyPollSample, elapsedInt)
    if okS and type(sample) == "table" then
      table.insert(samples, sample)
    else
      table.insert(samples, { t = elapsedInt, remoteCount = 0, descendantCount = 0, sig = "unavailable" })
    end
    if #samples >= maxSamples then break end
    local elapsedNow = osClockMs() - startedAt
    if elapsedNow >= windowMs then break end
    local sleepMs = intervalMs
    local remaining = windowMs - elapsedNow
    if remaining < sleepMs then sleepMs = remaining end
    if sleepMs <= 0 then break end
    waitSeconds(sleepMs / 1000)
  end
  return {
    samples = samples,
    windowMs = windowMs,
    intervalMs = intervalMs,
    maxSamples = maxSamples,
    count = #samples,
    hooks = hooks,
    active = spyActive,
    mode = spy.mode,
    filter = spy.filter,
    methods = spy.methods,
    -- B4: the samples in THIS result are tree signatures/counts only, even
    -- when a hook-backed session exists; they never carry call arguments.
    signaturesOnly = true,
    capturesArguments = false,
    note = hooks
      and "hook-backed spy session: sample signatures supplement the installed hook (state shared with remote_spy_start/remote_events)"
      or "inferred activity only: no hooks installed; compare sample signatures over the window",
  }
end

----------------------------------------------------------------------
-- Discover jobs: services_list / modules_list / module_dump (opt-in) /
-- tags_attributes / gui_buttons / nil_instances (executor-gated) /
-- script_bytecode (chunked latin1, tool parses server-side). Read-only
-- except module_dump with explicit optIn, which runs require() by design.
----------------------------------------------------------------------

-- Same register-budget treatment as the input section above: discover /
-- drawing / websocket / connections / gc / inventory / flow helpers are
-- self-contained; HANDLERS is the only shared surface. Body unindented so
-- line-anchored static tests stay stable.
(function()
local DISCOVER_MAX_LIMIT = 500
local DISCOVER_BYTECODE_CAP = 262144

local function discoverClampLimit(payload, default)
  local limit = math.floor(numField(payload, "limit", default or 200))
  if limit ~= limit then limit = default or 200 end
  if limit < 1 then limit = 1 end
  if limit > DISCOVER_MAX_LIMIT then limit = DISCOVER_MAX_LIMIT end
  return limit
end

local function discoverFindScript(payload)
  local target = payload.target
  if target == nil then target = payload.path end
  if target == nil then target = payload.name end
  if target == nil then target = payload.script end
  if target == nil then
    error("missing payload field: target (script name or path expected)", 0)
  end
  local insts = collectScriptInstances()
  if type(target) == "number" then return insts[target] end
  local t = tostringSafe(target)
  for i = 1, #insts do
    if instancePath(insts[i]) == t then return insts[i] end
  end
  for i = 1, #insts do
    if instanceName(insts[i]) == t then return insts[i], t end
  end
  for i = 1, #insts do
    local e = scriptEntry(insts[i])
    if ciContains(e.name, t) or ciContains(e.path, t) then return insts[i], t end
  end
  return nil, t
end

HANDLERS.services_list = function(payload)
  payload = payloadTable(payload)
  if GAME == nil then
    error("missing capability: game (DataModel global not available)", 0)
  end
  local names, seen = {}, {}
  local source = "default"
  local requested = payload.services
  if type(requested) == "table" and #requested > 0 then
    source = "payload"
    for i = 1, #requested do
      local n = requested[i]
      if type(n) == "string" then
        n = trimString(n)
        if n ~= "" and not seen[n] and #names < 200 then
          seen[n] = true
          table.insert(names, n)
        end
      end
    end
  else
    for i = 1, #DEFAULT_SERVICE_CANDIDATES do
      local n = DEFAULT_SERVICE_CANDIDATES[i]
      if not seen[n] then seen[n] = true; table.insert(names, n) end
    end
  end
  local present, absent = {}, {}
  for i = 1, #names do
    local n = names[i]
    local ok, svc = pcall(function() return GAME:FindService(n) end)
    if ok and svc ~= nil then
      table.insert(present, { name = n, className = instanceClass(svc) })
    elseif ok then
      table.insert(absent, { name = n, reason = "FindService returned nil (not created in this client)" })
    else
      table.insert(absent, { name = n, reason = truncateString(tostringSafe(svc), 300) })
    end
  end
  return {
    present = present, absent = absent, probed = #names,
    presentCount = #present, absentCount = #absent, source = source,
    note = "client-side presence only; server-only services may be absent",
    snapshotAt = osDateISO(),
  }
end

HANDLERS.modules_list = function(payload)
  payload = payloadTable(payload)
  if GAME == nil then
    error("missing capability: game (DataModel global not available)", 0)
  end
  local limit = discoverClampLimit(payload, 200)
  local cursor = math.floor(numField(payload, "cursor", 0))
  if cursor ~= cursor or cursor < 0 then cursor = 0 end
  local root = GAME
  if type(payload.rootPath) == "string" and trimString(payload.rootPath) ~= "" then
    root = resolveInstancePath(payload.rootPath)
  elseif type(payload.path) == "string" and trimString(payload.path) ~= "" then
    root = resolveInstancePath(payload.path)
  end
  local descs = getDescendantsList(root)
  local all = {}
  for i = 1, #descs do
    if instanceClass(descs[i]) == "ModuleScript" then
      table.insert(all, {
        name = instanceName(descs[i]), className = "ModuleScript",
        class = "ModuleScript", path = instancePath(descs[i]),
      })
    end
    if #all >= 10000 then break end
  end
  local page = {}
  local pageEnd = cursor + limit
  if pageEnd > #all then pageEnd = #all end
  for i = cursor + 1, pageEnd do table.insert(page, all[i]) end
  local out = {
    modules = page, total = #all, totalModules = #all, limit = limit,
    cursor = tostring(cursor), truncated = pageEnd < #all,
    snapshotAt = osDateISO(),
  }
  if pageEnd < #all then out.nextCursor = tostring(pageEnd) end
  return out
end

HANDLERS.module_dump = function(payload)
  payload = payloadTable(payload)
  if GAME == nil then
    error("missing capability: game (DataModel global not available)", 0)
  end
  if payload.optIn ~= true then
    error("module_dump requires optIn:true - require() executes module code", 0)
  end
  local inst = nil
  if (type(payload.path) == "string" and trimString(payload.path) ~= "")
    or (type(payload.name) == "string" and trimString(payload.name) ~= "") then
    local found, wanted = discoverFindScript(payload)
    inst = found
    if inst == nil then error("module not found: " .. tostringSafe(wanted), 0) end
  else
    error("missing payload field: path or name (ModuleScript expected)", 0)
  end
  local timeoutMs = math.floor(numField(payload, "timeoutMs", 3000))
  if timeoutMs ~= timeoutMs or timeoutMs < 0 then timeoutMs = 3000 end
  if timeoutMs > 10000 then timeoutMs = 10000 end
  local box = { done = false, ok = false, value = nil, err = nil }
  spawnThread(function()
    local ok, v = pcall(function() return require(inst) end)
    box.done = true
    box.ok = ok
    if ok then box.value = v else box.err = v end
  end)
  local waited = 0
  while not box.done and waited < timeoutMs do
    waitSeconds(0.05)
    waited = waited + 50
  end
  local base = {
    name = instanceName(inst), className = instanceClass(inst),
    class = instanceClass(inst), path = instancePath(inst),
    optIn = true, snapshotAt = osDateISO(),
  }
  if not box.done then
    base.ok = false
    base.abandonedThread = true
    base.error = "require timed out after " .. tostring(timeoutMs) .. "ms (abandoned thread may still run module code)"
    return base
  end
  if not box.ok then
    base.ok = false
    base.error = truncateString(tostringSafe(box.err), 500)
    return base
  end
  base.ok = true
  base.abandonedThread = false
  base.valueType = typeofSafe(box.value)
  base.value = serializeValue(box.value, 1, {})
  base.note = "functions in the returned table are labelled, never called"
  return base
end

HANDLERS.tags_attributes = function(payload)
  payload = payloadTable(payload)
  if GAME == nil then
    error("missing capability: game (DataModel global not available)", 0)
  end
  local limit = discoverClampLimit(payload, 20)
  local perTagLimit = math.floor(numField(payload, "perTagLimit", 50))
  if perTagLimit ~= perTagLimit or perTagLimit < 1 then perTagLimit = 50 end
  if perTagLimit > 200 then perTagLimit = 200 end
  local tagsOut, tagNames = {}, {}
  local okCs, cs = pcall(function() return GAME:FindService("CollectionService") end)
  if okCs and cs ~= nil then
    local okTags, allTags = pcall(function() return cs:GetAllTags() end)
    if okTags and type(allTags) == "table" then
      for i = 1, math.min(#allTags, limit) do table.insert(tagNames, tostringSafe(allTags[i])) end
    end
  end
  for t = 1, #tagNames do
    local tag = tagNames[t]
    local entry = { tag = tag, count = 0, instances = {}, truncated = false }
    local okTagged, tagged = pcall(function() return cs:GetTagged(tag) end)
    if okTagged and type(tagged) == "table" then
      entry.count = #tagged
      local take = math.min(#tagged, perTagLimit)
      if #tagged > take then entry.truncated = true end
      for i = 1, take do
        local inst = tagged[i]
        if isInstanceValue(inst) then
          table.insert(entry.instances, {
            name = instanceName(inst), className = instanceClass(inst), path = instancePath(inst),
          })
        end
      end
    else
      entry.error = truncateString(tostringSafe(tagged), 300)
    end
    table.insert(tagsOut, entry)
  end
  local out = {
    tags = tagsOut, tagCount = #tagNames, truncated = #tagNames >= limit,
    snapshotAt = osDateISO(),
  }
  local attrPath = payload.path
  if type(attrPath) == "string" and trimString(attrPath) ~= "" then
    local inst = resolveInstancePath(attrPath)
    local attrs = {}
    local okAttrs, dict = pcall(function() return inst:GetAttributes() end)
    local keys = 0
    if okAttrs and type(dict) == "table" then
      for k, v in pairs(dict) do
        if keys >= 50 then break end
        keys = keys + 1
        attrs[tostringSafe(k)] = serializeValue(v, 1, {})
      end
    end
    out.path = instancePath(inst)
    out.attributes = attrs
    out.attributeCount = keys
    if not okAttrs then out.attributesError = truncateString(tostringSafe(dict), 300) end
  end
  return out
end

HANDLERS.gui_buttons = function(payload)
  payload = payloadTable(payload)
  if GAME == nil then
    error("missing capability: game (DataModel global not available)", 0)
  end
  local limit = discoverClampLimit(payload, 200)
  local root = nil
  if type(payload.path) == "string" and trimString(payload.path) ~= "" then
    root = resolveInstancePath(payload.path)
  else
    local okPl, players = pcall(function() return GAME:FindService("Players") end)
    if okPl and players ~= nil then
      local okLp, lp = pcall(function() return players.LocalPlayer end)
      if okLp and lp ~= nil then
        local okPg, pg = pcall(function() return lp.PlayerGui end)
        if okPg then root = pg end
      end
    end
  end
  if root == nil then
    return { buttons = {}, total = 0, truncated = false, note = "PlayerGui unavailable", snapshotAt = osDateISO() }
  end
  local descs = getDescendantsList(root)
  local buttons, total = {}, 0
  local truncated = false
  for i = 1, #descs do
    local inst = descs[i]
    if isInstanceValue(inst) and explorerClassMatches(inst, "GuiButton") then
      total = total + 1
      if #buttons < limit then
        local text = nil
        local okText, tv = pcall(function() return inst.Text end)
        if okText and type(tv) == "string" then text = truncateString(tv, 200) end
        local visible = nil
        local okVis, vv = pcall(function() return inst.Visible end)
        if okVis and type(vv) == "boolean" then visible = vv end
        table.insert(buttons, {
          name = instanceName(inst), className = instanceClass(inst),
          class = instanceClass(inst), path = instancePath(inst),
          text = text, visible = visible,
        })
      else
        truncated = true
      end
    end
    if total >= 10000 then truncated = true; break end
  end
  return { buttons = buttons, total = total, truncated = truncated, snapshotAt = osDateISO() }
end

HANDLERS.nil_instances = function(payload)
  payload = payloadTable(payload)
  local fn = resolveName("getnilinstances")
  if not isFunctionValue(fn) then
    return { ok = false, error = "unavailable: getnilinstances not present" }
  end
  local limit = discoverClampLimit(payload, 200)
  local cursor = math.floor(numField(payload, "cursor", 0))
  if cursor ~= cursor or cursor < 0 then cursor = 0 end
  local classFilter = payload.className
  local ok, list = pcall(fn)
  if not ok or type(list) ~= "table" then
    return { ok = false, error = "getnilinstances failed: " .. truncateString(tostringSafe(list), 500) }
  end
  local all = {}
  for i = 1, #list do
    local inst = list[i]
    if isInstanceValue(inst) then
      local cl = instanceClass(inst)
      if classFilter == nil or tostringSafe(classFilter) == "" or cl == tostringSafe(classFilter) then
        table.insert(all, { name = instanceName(inst), className = cl, class = cl, parent = "nil" })
      end
    end
    if #all >= 10000 then break end
  end
  local page = {}
  local pageEnd = cursor + limit
  if pageEnd > #all then pageEnd = #all end
  for i = cursor + 1, pageEnd do table.insert(page, all[i]) end
  local out = {
    ok = true, instances = page, total = #all, limit = limit,
    cursor = tostring(cursor), truncated = pageEnd < #all, snapshotAt = osDateISO(),
  }
  if pageEnd < #all then out.nextCursor = tostring(pageEnd) end
  return out
end

-- Pure-Luau base64 (arithmetic only, no executor API). A-F2/A-F3: raw
-- latin1 chunks are not transport-safe - bytes >= 128 in a JSON string body
-- are mangled by UTF-8 decoding on the HTTP/JSON path (HttpService
-- JSONEncode output or the fallback encoder emitting raw high bytes), which
-- shifts every later offset and surfaces as parser errors such as
-- "varint-too-long" / bogus proto sizes. Base64 is pure ASCII and survives
-- any JSON transport; the host already decodes a `base64` field.
local DISCOVER_B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
local function discoverBase64(s)
  local out = {}
  local n = #s
  local i = 1
  while i <= n do
    local a = string.byte(s, i)
    local b = string.byte(s, i + 1)
    local c = string.byte(s, i + 2)
    local x = a * 65536 + (b or 0) * 256 + (c or 0)
    table.insert(out, string.sub(DISCOVER_B64, math.floor(x / 262144) % 64 + 1, math.floor(x / 262144) % 64 + 1))
    table.insert(out, string.sub(DISCOVER_B64, math.floor(x / 4096) % 64 + 1, math.floor(x / 4096) % 64 + 1))
    if b == nil then
      table.insert(out, "==")
    else
      table.insert(out, string.sub(DISCOVER_B64, math.floor(x / 64) % 64 + 1, math.floor(x / 64) % 64 + 1))
      if c == nil then
        table.insert(out, "=")
      else
        table.insert(out, string.sub(DISCOVER_B64, x % 64 + 1, x % 64 + 1))
      end
    end
    i = i + 3
  end
  return table.concat(out)
end

HANDLERS.script_bytecode = function(payload)
  payload = payloadTable(payload)
  if GAME == nil then
    error("missing capability: game (DataModel global not available)", 0)
  end
  local bytecodeFn = resolveName("getscriptbytecode")
  if not isFunctionValue(bytecodeFn) then
    error("missing capability: getscriptbytecode", 0)
  end
  local found, wanted = discoverFindScript(payload)
  if found == nil then error("script not found: " .. tostringSafe(wanted), 0) end
  local entry = scriptEntry(found)
  local ok, bc = pcall(bytecodeFn, found)
  if not ok then error("getscriptbytecode failed: " .. tostringSafe(bc), 0) end
  if type(bc) ~= "string" then
    error("getscriptbytecode failed: expected string, got " .. typeofSafe(bc), 0)
  end
  local fullLen = #bc
  local truncated = false
  if fullLen > DISCOVER_BYTECODE_CAP then
    bc = string.sub(bc, 1, DISCOVER_BYTECODE_CAP)
    truncated = true
  end
  -- Base64 (ASCII-safe) instead of latin1 chunks: see discoverBase64 above.
  -- The host decodes rec.base64 before parsing; the latin1-chunks branch on
  -- the host remains for older loaders.
  local encoded = discoverBase64(bc)
  return {
    name = entry.name, class = entry.class, className = entry.class,
    path = entry.path, encoding = "base64", base64 = encoded,
    byteLength = fullLen, returnedBytes = #bc,
    truncated = truncated,
    note = "base64 (ASCII-safe through JSON/UTF-8 transport), capped at 262144 bytes; decode before parsing (truncation documented)",
  }
end

----------------------------------------------------------------------
-- Fix18 gated jobs: Drawing, WebSocket, getconnections, GC scan,
-- saveinstance, telemetry, and instance mutation (set/create/destroy).
--
-- Every handler capability-checks FIRST and throws a structured
-- "missing capability: <name>" error when the executor API is absent;
-- nothing is faked or stubbed here. Resource state lives in STATE and is
-- capped; the loader keeps NO undo bookkeeping (the host bridge undo ledger
-- records previous values). Connection descriptors are read-only: a
-- connection's Function is only tostring'd, never called, and Fire/Disconnect
-- are never invoked.
----------------------------------------------------------------------

local DRAWING_MAX_OBJECTS = 64
local WS_MAX_SOCKETS = 16
local WS_MESSAGE_CAP = 200
local WS_POLL_DEFAULT = 50
local WS_POLL_MAX = 200
local CONNECTIONS_CAP = 200
local GC_SCAN_ENTRY_CAP = 200000
local GC_SAMPLE_DEFAULT = 25
local GC_SAMPLE_MAX = 200
local MUTATION_MAX_PROPERTIES = 100
local INVENTORY_SUMMARY_CAP = 50000

----------------------------------------------------------------------
-- Drawing jobs: drawing_create / drawing_update / drawing_remove / drawing_list
-- Gated on Drawing.new. Props are scalars (boolean/number/string) or canonical
-- tagged tables rebuilt via deserializeValue (Vector3/Color3/UDim2/Enum/...);
-- live objects are tracked in STATE.drawings[id] = {obj, type, seq}.
----------------------------------------------------------------------

local function requireDrawingNew()
  local newFn = resolveName("Drawing.new")
  if not isFunctionValue(newFn) then
    error("missing capability: Drawing.new", 0)
  end
  return newFn
end

-- Apply scalar props (and tagged tables: {__type="Vector3"...}, Color3,
-- UDim2, Enum, ...) one key at a time under pcall. Scalars pass through
-- unchanged; tagged tables are rebuilt through deserializeValue (the same
-- inverse-serializer contract as remote_fire, Cell C), so Drawing props such
-- as From/To/Position/Size (Vector2), Color (Color3) and ZIndex/Enum
-- properties work. results (optional) is a per-key report {ok=true} /
-- {ok=false, error=...}; returns the applied map (wire values: scalars and
-- canonical tagged tables) so the bridge sees the shape it sent.
local function drawingApplyProps(obj, props, results)
  local applied = {}
  if type(props) ~= "table" then return applied end
  for key, rawValue in pairs(props) do
    local propName = tostringSafe(key)
    local value = rawValue
    local tv = type(value)
    local convErr = nil
    if tv ~= "boolean" and tv ~= "number" and tv ~= "string" then
      if tv == "table" then
        local okConv, convOrErr = pcall(deserializeValue, value, 0)
        if okConv then
          value = convOrErr
        else
          convErr = "unsupported property value type: " .. typeofSafe(rawValue)
            .. " (tagged table rejected: " .. tostringSafe(convOrErr) .. ")"
        end
      else
        convErr = "unsupported property value type: " .. typeofSafe(rawValue)
          .. " (expected boolean/number/string or tagged table)"
      end
    end
    if convErr ~= nil then
      if results ~= nil then
        results[propName] = { ok = false, error = truncateString(tostringSafe(convErr), 200) }
      end
    else
      local okSet, setErr = pcall(function() obj[propName] = value end)
      if okSet then
        applied[propName] = rawValue
        if results ~= nil then results[propName] = { ok = true } end
      elseif results ~= nil then
        results[propName] = { ok = false, error = truncateString(tostringSafe(setErr), 200) }
      end
    end
  end
  return applied
end

HANDLERS.drawing_create = function(payload)
  payload = payloadTable(payload)
  local newFn = requireDrawingNew()
  local drawType = payload.type
  if drawType == nil then drawType = payload.class end
  if type(drawType) ~= "string" or trimString(drawType) == "" then
    error("missing payload field: type (non-empty string expected)", 0)
  end
  drawType = trimString(drawType)
  local live = 0
  for _id in pairs(STATE.drawings) do live = live + 1 end
  if live >= DRAWING_MAX_OBJECTS then
    error("drawing cap reached: " .. tostring(DRAWING_MAX_OBJECTS) .. " live objects; remove one first", 0)
  end
  local okNew, obj = pcall(newFn, drawType)
  if not okNew then
    error("Drawing.new(" .. drawType .. ") failed: " .. tostringSafe(obj), 0)
  end
  if obj == nil then
    error("Drawing.new(" .. drawType .. ") returned nil", 0)
  end
  STATE.drawingSeq = STATE.drawingSeq + 1
  local id = "d" .. tostring(STATE.drawingSeq)
  local rawProps = payload.props
  if rawProps == nil then rawProps = payload.properties end
  local results = {}
  local applied = drawingApplyProps(obj, rawProps, results)
  STATE.drawings[id] = {
    obj = obj,
    type = drawType,
    seq = STATE.drawingSeq,
    createdAt = osDateISO(),
  }
  return { id = id, type = drawType, props = applied, results = results }
end

HANDLERS.drawing_update = function(payload)
  payload = payloadTable(payload)
  requireDrawingNew()
  local id = tostringSafe(payload.id)
  local rec = STATE.drawings[id]
  if rec == nil then
    error("unknown drawing id: " .. id, 0)
  end
  local rawProps = payload.props
  if rawProps == nil then rawProps = payload.properties end
  if type(rawProps) ~= "table" then
    error("missing payload field: props (table expected)", 0)
  end
  local results = {}
  local applied = drawingApplyProps(rec.obj, rawProps, results)
  local anyFailed = false
  for _prop, r in pairs(results) do
    if r.ok ~= true then anyFailed = true end
  end
  return { id = id, type = rec.type, props = applied, results = results, ok = not anyFailed }
end

HANDLERS.drawing_remove = function(payload)
  payload = payloadTable(payload)
  requireDrawingNew()
  local id = tostringSafe(payload.id)
  local rec = STATE.drawings[id]
  if rec == nil then
    error("unknown drawing id: " .. id, 0)
  end
  local destroyed = false
  local destroyErr = nil
  local okDestroy, errDestroy = pcall(function() return rec.obj:Destroy() end)
  if okDestroy then
    destroyed = true
  else
    destroyErr = tostringSafe(errDestroy)
    -- Legacy Drawing objects expose :Remove(); try it before failing.
    local okRemove, errRemove = pcall(function() return rec.obj:Remove() end)
    if okRemove then
      destroyed = true
      destroyErr = nil
    else
      destroyErr = destroyErr .. "; Remove: " .. tostringSafe(errRemove)
    end
  end
  STATE.drawings[id] = nil
  if not destroyed then
    error("drawing destroy failed for " .. id .. ": " .. tostringSafe(destroyErr), 0)
  end
  return { id = id, type = rec.type, removed = true, destroyed = true }
end

HANDLERS.drawing_list = function(payload)
  payload = payloadTable(payload)
  requireDrawingNew()
  local ids = {}
  for id in pairs(STATE.drawings) do table.insert(ids, id) end
  table.sort(ids)
  local out = {}
  local own = {}
  for i = 1, #ids do
    local rec = STATE.drawings[ids[i]]
    if rec ~= nil then
      own[rec.obj] = ids[i]
      table.insert(out, { id = ids[i], type = rec.type, foreign = false })
    end
  end
  -- Foreign Drawing objects (created by the game or another script) are not in
  -- our cache by construction. Probe the executor Drawing library's object
  -- cache when reachable, then a bounded getgc scan; report the scope honestly
 -- instead of silently returning count:0 .
  local scope = "tool"
  local foreignCount = 0
  local gcScanned = 0
  local function addForeign(obj, origin)
    if obj == nil or own[obj] ~= nil then return end
    foreignCount = foreignCount + 1
    if #out >= DRAWING_MAX_OBJECTS + 200 then return end
    local t = nil
    local tv = safeIndex(obj, "Type")
    if type(tv) == "string" then t = tv end
    if t == nil then
      local cv = safeIndex(obj, "ClassName")
      if type(cv) == "string" then t = cv end
    end
    table.insert(out, { type = t, foreign = true, origin = origin })
  end
  local drawingLib = resolveName("Drawing")
  if type(drawingLib) == "table" then
    scope = "tool+drawing-cache"
    local cacheNames = { "objects", "cache", "drawings", "__objects", "_objects" }
    for ci = 1, #cacheNames do
      local cache = safeIndex(drawingLib, cacheNames[ci])
      if type(cache) == "table" then
        for _k, v in pairs(cache) do
          if own[v] == nil then
            local isDrawing = typeofSafe(v) == "Drawing"
            if not isDrawing then
              isDrawing = safeIndex(v, "Remove") ~= nil or safeIndex(v, "Destroy") ~= nil
            end
            if isDrawing then addForeign(v, "Drawing." .. cacheNames[ci]) end
          end
        end
      end
    end
  end
  local getgcFn = resolveName("getgc")
  if isFunctionValue(getgcFn) then
    scope = scope .. "+gc-scan"
    local okGc, heap = pcall(getgcFn, true)
    if not okGc then okGc, heap = pcall(getgcFn) end
    if okGc and type(heap) == "table" then
      local cap = 20000
      if payload.maxScan ~= nil then
        cap = math.floor(tonumber(payload.maxScan) or cap)
        if cap < 1 then cap = 1 end
        if cap > 200000 then cap = 200000 end
      end
      for i = 1, #heap do
        if i > cap then break end
        gcScanned = i
        local v = heap[i]
        if own[v] == nil and typeofSafe(v) == "Drawing" then addForeign(v, "getgc") end
      end
    end
  end
  local res = { drawings = out, count = #out, cap = DRAWING_MAX_OBJECTS, scope = scope, foreignCount = foreignCount }
  if scope ~= "tool" then res.gcScanned = gcScanned end
  if scope == "tool" then
    res.note = "scope=tool: only Drawing objects created through this loader are enumerable; foreign Drawing.new objects are not discoverable in this environment (no Drawing cache or getgc)"
  end
  return res
end

----------------------------------------------------------------------
-- WebSocket jobs: ws_connect / ws_send / ws_poll / ws_close.
-- Gated on WebSocket.connect then WebSocket.new (presence matrix). Incoming
-- messages buffer in STATE.websockets[id].messages, capped at WS_MESSAGE_CAP
-- (oldest dropped, `dropped` counted). State is removed on ws_close.
----------------------------------------------------------------------

local function resolveWebSocketFactory()
  local connectFn = resolveName("WebSocket.connect")
  if isFunctionValue(connectFn) then return connectFn, "WebSocket.connect" end
  local newFn = resolveName("WebSocket.new")
  if isFunctionValue(newFn) then return newFn, "WebSocket.new" end
  return nil, nil
end

local function requireWebSocketFactory()
  local fn, usedName = resolveWebSocketFactory()
  if fn == nil then
    error("missing capability: WebSocket.connect (WebSocket.new also unavailable)", 0)
  end
  return fn, usedName
end

local function wsPushMessage(rec, data)
  local text
  if type(data) == "string" then
    text = truncateString(data, SERIALIZE_STRING_LIMIT)
  else
    text = truncateString(tostringSafe(data), SERIALIZE_STRING_LIMIT)
  end
  rec.msgSeq = (rec.msgSeq or 0) + 1
  if #rec.messages >= WS_MESSAGE_CAP then
    table.remove(rec.messages, 1)
    rec.dropped = (rec.dropped or 0) + 1
  end
  table.insert(rec.messages, { seq = rec.msgSeq, data = text, time = osClockMs() })
end

-- Attach OnMessage / OnClose when the executor's socket exposes those events.
-- Callbacks are pcall-isolated, never yield, and only append to the capped
-- buffer. Both are best-effort: a socket without events still buffers nothing
-- and ws_poll reports closed from the close call.
local function wsAttachEvents(rec)
  local sock = rec.sock
  local onMessage = safeIndex(sock, "OnMessage")
  if onMessage ~= nil and isFunctionValue(safeIndex(onMessage, "Connect")) then
    local okConn, conn = pcall(function()
      return onMessage:Connect(function(data)
        pcall(wsPushMessage, rec, data)
      end)
    end)
    if okConn and conn ~= nil then rec.msgConn = conn end
  end
  local onClose = safeIndex(sock, "OnClose")
  if onClose ~= nil and isFunctionValue(safeIndex(onClose, "Connect")) then
    local okConn, conn = pcall(function()
      return onClose:Connect(function(a, b)
        rec.closed = true
        if a ~= nil then rec.closeInfo = truncateString(tostringSafe(a), 200) end
        if b ~= nil then rec.closeInfo = truncateString(tostringSafe(b), 200) end
      end)
    end)
    if okConn and conn ~= nil then rec.closeConn = conn end
  end
end

HANDLERS.ws_connect = function(payload)
  payload = payloadTable(payload)
  local factory, usedName = requireWebSocketFactory()
  local url = payload.url
  if type(url) ~= "string" or trimString(url) == "" then
    error("missing payload field: url (non-empty string expected)", 0)
  end
  url = trimString(url)
  if string.sub(url, 1, 5) ~= "ws://" and string.sub(url, 1, 6) ~= "wss://" then
    error("invalid ws url: must start with ws:// or wss://", 0)
  end
  local live = 0
  for _id in pairs(STATE.websockets) do live = live + 1 end
  if live >= WS_MAX_SOCKETS then
    error("websocket cap reached: " .. tostring(WS_MAX_SOCKETS) .. " open sockets; close one first", 0)
  end
  local okConn, sock = pcall(factory, url)
  if not okConn then
    error(usedName .. " failed for " .. url .. ": " .. tostringSafe(sock), 0)
  end
  if sock == nil then
    error(usedName .. " returned nil for " .. url, 0)
  end
  STATE.wsSeq = STATE.wsSeq + 1
  local id = "ws" .. tostring(STATE.wsSeq)
  local rec = {
    sock = sock,
    url = url,
    api = usedName,
    seq = STATE.wsSeq,
    messages = {},
    msgSeq = 0,
    dropped = 0,
    closed = false,
    closeInfo = nil,
    msgConn = nil,
    closeConn = nil,
  }
  wsAttachEvents(rec)
  STATE.websockets[id] = rec
  return { id = id, url = url, api = usedName, connected = true }
end

HANDLERS.ws_send = function(payload)
  payload = payloadTable(payload)
  requireWebSocketFactory()
  local id = tostringSafe(payload.id)
  local rec = STATE.websockets[id]
  if rec == nil then
    error("unknown websocket id: " .. id, 0)
  end
  if payload.data == nil then
    error("missing payload field: data (string expected)", 0)
  end
  local data = payload.data
  if type(data) ~= "string" then data = tostringSafe(data) end
  if rec.closed then
    error("websocket is closed: " .. id, 0)
  end
  local okSend, sendErr = pcall(function() return rec.sock:Send(data) end)
  if not okSend then
    error("websocket send failed for " .. id .. ": " .. tostringSafe(sendErr), 0)
  end
  return { id = id, sent = true, bytes = #data }
end

HANDLERS.ws_poll = function(payload)
  payload = payloadTable(payload)
  requireWebSocketFactory()
  local id = tostringSafe(payload.id)
  local rec = STATE.websockets[id]
  if rec == nil then
    error("unknown websocket id: " .. id, 0)
  end
  local limit = numField(payload, "limit", WS_POLL_DEFAULT)
  limit = math.floor(limit)
  if limit < 1 then limit = 1 end
  if limit > WS_POLL_MAX then limit = WS_POLL_MAX end
  local out = {}
  while #out < limit and #rec.messages > 0 do
    table.insert(out, table.remove(rec.messages, 1))
  end
  return {
    id = id,
    messages = out,
    count = #out,
    pending = #rec.messages,
    closed = rec.closed == true,
    closeInfo = rec.closeInfo,
    dropped = rec.dropped or 0,
  }
end

HANDLERS.ws_close = function(payload)
  payload = payloadTable(payload)
  requireWebSocketFactory()
  local id = tostringSafe(payload.id)
  local rec = STATE.websockets[id]
  if rec == nil then
    error("unknown websocket id: " .. id, 0)
  end
  local code = tonumber(payload.code)
  local reason = payload.reason
  local closeErr = nil
  local okClose, errClose = pcall(function()
    if code ~= nil and type(reason) == "string" then
      return rec.sock:Close(code, reason)
    elseif code ~= nil then
      return rec.sock:Close(code)
    end
    return rec.sock:Close()
  end)
  if not okClose then
    closeErr = tostringSafe(errClose)
    -- Some executors reject the optional args; retry a bare Close() once.
    if code ~= nil then
      local okBare = pcall(function() return rec.sock:Close() end)
      if okBare then closeErr = nil end
    end
  end
  pcall(function()
    if rec.msgConn ~= nil then rec.msgConn:Disconnect() end
  end)
  pcall(function()
    if rec.closeConn ~= nil then rec.closeConn:Disconnect() end
  end)
  rec.closed = true
  STATE.websockets[id] = nil
  if closeErr ~= nil then
    error("websocket close failed for " .. id .. ": " .. tostringSafe(closeErr), 0)
  end
  return { id = id, url = rec.url, closed = true, messagesDropped = rec.dropped or 0 }
end

----------------------------------------------------------------------
-- getconnections: gated on getconnections(signal). Read-only descriptors:
-- {closure?, closureType?, state?, enabled?}. connection.Function is only
-- tostring'd, never called. Signal resolves from {instancePath?|path?,
-- signalName?} or a dotted signalName ("game.Workspace.ChildAdded") or a
-- bare signal name on game / LocalPlayer.
----------------------------------------------------------------------

local function resolveSignalFromPayload(payload)
  local instancePath = payload.instancePath
  if instancePath == nil then instancePath = payload.path end
  local signalName = payload.signalName
  if signalName == nil then signalName = payload.signal end
  local function readSignal(inst, name)
    if inst == nil or type(name) ~= "string" or name == "" then return nil end
    local okV, v = pcall(function() return inst[name] end)
    if okV and v ~= nil then return v end
    return nil
  end
  if type(signalName) == "string" then signalName = trimString(signalName) end
  if type(instancePath) == "string" and trimString(instancePath) ~= "" then
    local inst = resolveInstancePath(trimString(instancePath))
    if type(signalName) == "string" and signalName ~= "" then
      local sig = readSignal(inst, signalName)
      if sig == nil then
        error("signal not found: " .. trimString(instancePath) .. "." .. signalName, 0)
      end
      return sig, trimString(instancePath) .. "." .. signalName
    end
    if typeofSafe(inst) == "RBXScriptSignal" then return inst, trimString(instancePath) end
    error("signalName required: " .. trimString(instancePath) .. " is a " .. instanceClass(inst)
      .. ", not an RBXScriptSignal", 0)
  end
  if type(signalName) == "string" and signalName ~= "" then
    local name = signalName
    local lastDot = nil
    for i = #name, 1, -1 do
      if string.sub(name, i, i) == "." then lastDot = i break end
    end
    if lastDot ~= nil then
      local parentPath = string.sub(name, 1, lastDot - 1)
      local member = string.sub(name, lastDot + 1)
      if parentPath ~= "" and member ~= "" then
        local okParent, parent = pcall(resolveInstancePath, parentPath)
        if okParent and parent ~= nil then
          local sig = readSignal(parent, member)
          if sig ~= nil then return sig, name end
        end
      end
    end
    local sig = readSignal(GAME, name)
    if sig == nil then
      local players = getService("Players")
      if players ~= nil then
        local okLp, lp = pcall(function() return players.LocalPlayer end)
        if okLp and lp ~= nil then sig = readSignal(lp, name) end
      end
    end
    if sig ~= nil then return sig, name end
    error("signal not found: " .. name, 0)
  end
  error("missing payload field: signalName or instancePath (non-empty string expected)", 0)
end

HANDLERS.getconnections = function(payload)
  payload = payloadTable(payload)
  local gcsFn = resolveName("getconnections")
  if not isFunctionValue(gcsFn) then
    error("missing capability: getconnections", 0)
  end
  local signal, signalDesc = resolveSignalFromPayload(payload)
  if typeofSafe(signal) ~= "RBXScriptSignal" and not isFunctionValue(safeIndex(signal, "Connect")) then
    error("target is not an RBXScriptSignal: " .. tostringSafe(signalDesc), 0)
  end
  local okList, list = pcall(gcsFn, signal)
  if not okList then
    error("getconnections failed: " .. tostringSafe(list), 0)
  end
  if type(list) ~= "table" then
    error("getconnections returned " .. typeofSafe(list) .. " (table expected)", 0)
  end
  local descriptors = {}
  local truncated = false
  local total = #list
  for i = 1, total do
    if #descriptors >= CONNECTIONS_CAP then
      truncated = true
      break
    end
    local conn = list[i]
    local d = {}
    -- Read-only: connection.Function is tostring'd in pcall, NEVER called.
    local okFn, fn = pcall(function() return conn.Function end)
    if okFn and fn ~= nil then
      d.closure = truncateString(tostringSafe(fn), 160)
      d.closureType = typeofSafe(fn)
    end
    local okState, st = pcall(function() return conn.State end)
    if okState and st ~= nil then
      d.state = truncateString(tostringSafe(st), 60)
    end
    local okEnabled, en = pcall(function() return conn.Enabled end)
    if okEnabled and type(en) == "boolean" then d.enabled = en end
    table.insert(descriptors, d)
  end
  return {
    signal = signalDesc,
    connections = descriptors,
    count = #descriptors,
    total = total,
    truncated = truncated,
    cap = CONNECTIONS_CAP,
    note = "read-only descriptors; connection.Function is never called, Fire/Disconnect are never invoked",
  }
end

----------------------------------------------------------------------
-- GC scan (gc_scan, alias search_gc): gated on getgc. getgc(includeTables)
-- where includeTables = (payload.includeTables == true); falls back to a
-- no-arg call for executors whose getgc takes no parameter. Returns a type
-- histogram + a capped sample of serialized values (functions are described
-- by tostring only, never called).
----------------------------------------------------------------------

local function gcScanHandler(payload)
  payload = payloadTable(payload)
  local getgcFn = resolveName("getgc")
  if not isFunctionValue(getgcFn) then
    error("missing capability: getgc", 0)
  end
  local includeTables = payload.includeTables == true
  local okGc, heap = pcall(getgcFn, includeTables)
  if not okGc then
    okGc, heap = pcall(getgcFn)
  end
  if not okGc then
    error("getgc failed: " .. tostringSafe(heap), 0)
  end
  if type(heap) ~= "table" then
    error("getgc returned " .. typeofSafe(heap) .. " (table expected)", 0)
  end
  local typeFilter = payload.typeFilter
  if type(typeFilter) ~= "string" or trimString(typeFilter) == "" then
    typeFilter = nil
  else
    typeFilter = trimString(typeFilter)
  end
  -- upvalueContains: {key?, value?} keeps only functions whose upvalues match.
  -- filtergc is preferred when the executor has it (it walks the whole heap);
  -- otherwise the GC_SCAN_ENTRY_CAP-bounded loop below filters manually.
  local upvFilter = payload.upvalueContains
  if type(upvFilter) ~= "table" then upvFilter = nil end
  local upvKey = upvFilter ~= nil and type(upvFilter.key) == "string" and upvFilter.key or nil
  -- hasUpvValue is explicit: value=false is a real filter, not "no value"
  -- (the `and/or` chain would collapse false to nil and skip the filter).
  local hasUpvValue = upvFilter ~= nil and upvFilter.value ~= nil
  local upvValue = nil
  if hasUpvValue then upvValue = upvFilter.value end
  local hasUpvFilter = upvFilter ~= nil and (upvKey ~= nil or hasUpvValue)
  local function upvalueMatches(fn)
    if not isFunctionValue(fn) then return false end
    local ups = LC.upvaluesOf(fn)
    if type(ups) ~= "table" then return false end
    for uk, uv in pairs(ups) do
      if upvKey == nil or tostringSafe(uk) == upvKey then
        if not hasUpvValue then return true end
        if uv == upvValue then return true end
        local tuv = type(uv)
        if (tuv == "string" or tuv == "number" or tuv == "boolean")
          and tostringSafe(uv) == tostringSafe(upvValue) then
          return true
        end
      end
    end
    return false
  end
  local filterSource = nil
  if hasUpvFilter then
    local filterGcFn = resolveName("filtergc")
    if isFunctionValue(filterGcFn) then
      local okF, hits = pcall(filterGcFn, "function", function(fn) return upvalueMatches(fn) end)
      if okF and type(hits) == "table" then
        heap = hits
        filterSource = "filtergc"
      end
    end
    if filterSource == nil then filterSource = "getgc-manual" end
  end
  local limit = numField(payload, "limit", GC_SAMPLE_DEFAULT)
  limit = math.floor(limit)
  if limit < 0 then limit = 0 end
  if limit > GC_SAMPLE_MAX then limit = GC_SAMPLE_MAX end
  local total = #heap
  local scanCap = total
  if scanCap > GC_SCAN_ENTRY_CAP then scanCap = GC_SCAN_ENTRY_CAP end
  local histogram = {}
  local sample = {}
  local scanned = 0
  for i = 1, scanCap do
    local v = heap[i]
    local t = typeofSafe(v)
    if (typeFilter == nil or t == typeFilter)
      and (not hasUpvFilter or filterSource == "filtergc" or upvalueMatches(v)) then
      scanned = scanned + 1
      histogram[t] = (histogram[t] or 0) + 1
      if #sample < limit then
        local okS, sv = pcall(serializeValue, v, 2, {})
        if okS and sv ~= nil then
          local item = { type = t, value = sv }
          if t == "function" then item.handle = LC.registerFunction(v) end
          table.insert(sample, item)
        end
      end
    end
  end
  local out = {
    total = total,
    scanned = scanned,
    scanCap = GC_SCAN_ENTRY_CAP,
    histogram = histogram,
    sample = sample,
    sampleLimit = limit,
    includeTables = includeTables,
    scannedAt = osDateISO(),
    note = "serialized samples are read-only; functions are described, never called",
  }
  if typeFilter ~= nil then out.typeFilter = typeFilter end
  if hasUpvFilter then
    out.upvalueContains = { key = upvKey, value = upvValue, source = filterSource }
  end
  if total > scanCap then out.truncated = true end
  return out
end
HANDLERS.gc_scan = gcScanHandler
-- Alias: the tool requirements name this job search_gc; same handler/payload.
HANDLERS.search_gc = gcScanHandler

----------------------------------------------------------------------
-- saveinstance_export: built-in pure-Luau serializer (closure-wrapped
-- below; writes loader-FS slices direct to the final .rbxl/.rbxm path, chunk-job fallback, executor
-- saveinstance() only as scan-gated arg-free fallback). buildInventorySummary
-- is retained as the legacy bounded-histogram helper for older static
-- consumers; the serializer's own histogram respects maxInstances.
----------------------------------------------------------------------

local function buildInventorySummary()
  if GAME == nil then
    return { inventorySummary = nil, histogramError = "game unavailable" }
  end
  local okDesc, descs = pcall(function() return GAME:GetDescendants() end)
  if not okDesc or type(descs) ~= "table" then
    return { inventorySummary = nil, histogramError = truncateString(tostringSafe(descs), 200) }
  end
  local counts = {}
  local total = #descs
  local counted = 0
  for i = 1, total do
    if i > INVENTORY_SUMMARY_CAP then break end
    local cl = instanceClass(descs[i])
    counts[cl] = (counts[cl] or 0) + 1
    counted = i
  end
  return {
    inventorySummary = {
      total = total,
      counted = counted,
      capped = counted < total,
      byClass = counts,
    },
    note = "histogram counts only; no files written client-side",
  }
end

-- saveinstance_export: built-in pure-Luau serializer (frozen design
-- docs/research/saveinstance/serializer-design.md D1-D12). Binary
-- .rbxl/.rbxm uncompressed v1 primary; XML .rbxlx/.rbxmx diagnostic.
-- Clean-room implementation from the MIT rbx-dom format spec/DB below;
-- no AGPL USSI-lineage code. Executor saveinstance() is only the
-- scan-gated, arg-free fallback in the chain (design section 3).
-- Register budget: this whole section is one-shot closure-wrapped
-- (like the input/discover sections) so its locals never join the
-- main chunk's 200-local budget.
(function()
local siBuffer = nil
do
  local okBuf, bufLib = pcall(function() return buffer end)
  if okBuf then siBuffer = bufLib end
  if siBuffer == nil then siBuffer = resolveName("buffer") end
end
local siActiveExport = nil
local siChunkSessions = {}

local SI_DEFAULT_MAX_INSTANCES = 200000
local SI_HARD_MAX_INSTANCES = 1000000
local SI_DEFAULT_MAX_BYTES = 268435456
local SI_HARD_MAX_BYTES = 1073741824
local SI_DEFAULT_TIME_BUDGET_MS = 600000
local SI_HARD_TIME_BUDGET_MS = 3600000
local SI_DEFAULT_CHUNK_BYTES = 4194304
local SI_HARD_CHUNK_BYTES = 16777216
local SI_JOB_CHUNK_MAX = 2097152
local SI_DEFAULT_SCRIPT_TIMEOUT_MS = 3000

local function siClampInt(raw, def, hardMax)
  local v = math.floor(tonumber(raw) or def)
  if v ~= v or v < 1 then v = 1 end
  if v > hardMax then v = hardMax end
  return v
end

local function siFailThrow(code, reason)
  error("SI_FAIL:" .. code .. ":" .. reason, 0)
end

local function siParseFail(errText)
  local code, reason = string.match(tostringSafe(errText), "^SI_FAIL:([^:]+):(.+)$")
  if code ~= nil then return code, reason end
  return "io", "serializer_unavailable"
end

local function siSanitizeId(raw, fallback)
  local s = raw
  if type(s) ~= "string" or s == "" then s = fallback end
  if type(s) ~= "string" or s == "" then return nil end
  s = string.gsub(s, "[^%w%-]", "_")
  if #s > 80 then s = string.sub(s, 1, 80) end
  return s
end

local function siNewExportId()
  return "si-" .. tostring(math.floor(osClockMs())) .. "-" .. tostring(math.random(100000, 999999))
end

-- Byte helpers (pure arithmetic where possible; buffer only for floats).
local function siU8(n)
  n = math.floor(tonumber(n) or 0) % 256
  return string.char(n)
end

local function siU16LE(n)
  n = math.floor(tonumber(n) or 0) % 65536
  return string.char(n % 256, math.floor(n / 256))
end

local function siU32LE(n)
  n = math.floor(tonumber(n) or 0) % 4294967296
  local b1 = n % 256
  n = math.floor(n / 256)
  local b2 = n % 256
  n = math.floor(n / 256)
  local b3 = n % 256
  local b4 = math.floor(n / 256) % 256
  return string.char(b1, b2, b3, b4)
end

local function siU32BE(n)
  n = math.floor(tonumber(n) or 0) % 4294967296
  local b4 = n % 256
  n = math.floor(n / 256)
  local b3 = n % 256
  n = math.floor(n / 256)
  local b2 = n % 256
  local b1 = math.floor(n / 256) % 256
  return string.char(b1, b2, b3, b4)
end

local function siI16BE(n)
  n = math.floor(tonumber(n) or 0) % 65536
  return string.char(math.floor(n / 256), n % 256)
end

local function siTransform32(x)
  x = math.floor(tonumber(x) or 0)
  if x >= 0 then return 2 * x end
  return -2 * x - 1
end

local function siI32BETransformed(x)
  return siU32BE(siTransform32(x))
end

local function siF32Bits(v)
  if siBuffer == nil then return nil end
  local ok, bits = pcall(function()
    local b = siBuffer.create(4)
    siBuffer.writef32(b, 0, tonumber(v) or 0)
    return siBuffer.readu32(b, 0)
  end)
  if ok and type(bits) == "number" then return bits end
  return nil
end

-- Roblox float format (rbx-dom binary.md): big-endian exponent|mantissa|sign.
local function siRobloxF32BE(v)
  local bits = siF32Bits(v)
  if bits == nil then return string.char(0, 0, 0, 0) end
  bits = math.floor(bits)
  local sign = math.floor(bits / 2147483648) % 2
  local exp = math.floor(bits / 8388608) % 256
  local mant = bits % 8388608
  return siU32BE(exp * 16777216 + mant * 2 + sign)
end

local function siF32LE(v)
  if siBuffer == nil then return string.char(0, 0, 0, 0) end
  local ok, s = pcall(function()
    local b = siBuffer.create(4)
    siBuffer.writef32(b, 0, tonumber(v) or 0)
    return siBuffer.tostring(b)
  end)
  if ok and type(s) == "string" and #s == 4 then return s end
  return string.char(0, 0, 0, 0)
end

local function siF64LE(v)
  if siBuffer == nil then return string.rep("\0", 8) end
  local ok, s = pcall(function()
    local b = siBuffer.create(8)
    siBuffer.writef64(b, 0, tonumber(v) or 0)
    return siBuffer.tostring(b)
  end)
  if ok and type(s) == "string" and #s == 8 then return s end
  return string.rep("\0", 8)
end

local function siI64BETransformed(v)
  local x = math.floor(tonumber(v) or 0)
  local t
  if x >= 0 then t = 2 * x else t = -2 * x - 1 end
  if siBuffer ~= nil then
    local ok, s = pcall(function()
      local b = siBuffer.create(8)
      siBuffer.writei64(b, 0, t)
      local le = siBuffer.tostring(b)
      return string.char(string.byte(le, 8), string.byte(le, 7), string.byte(le, 6), string.byte(le, 5),
        string.byte(le, 4), string.byte(le, 3), string.byte(le, 2), string.byte(le, 1))
    end)
    if ok and type(s) == "string" and #s == 8 then return s end
  end
  return string.rep("\0", 8)
end

local function siStrBytes(s)
  if type(s) ~= "string" then s = "" end
  return siU32LE(#s) .. s
end

local function siInterleave(list, width)
  if #list == 0 then return "" end
  if siBuffer ~= nil then
    local okBuf, out = pcall(function()
      local total = #list * width
      local buf = siBuffer.create(total)
      local off = 0
      for b = 1, width do
        for i = 1, #list do
          siBuffer.writeu8(buf, off, string.byte(list[i], b))
          off = off + 1
        end
      end
      return siBuffer.tostring(buf)
    end)
    if okBuf and type(out) == "string" and #out == #list * width then return out end
  end
  local parts = {}
  for b = 1, width do
    for i = 1, #list do
      parts[#parts + 1] = string.sub(list[i], b, b)
    end
  end
  return table.concat(parts)
end

-- Referent array: delta accumulation from 0, transformed i32, interleaved.
local function siEncodeReferents(refs)
  local enc = {}
  local prev = 0
  for i = 1, #refs do
    local r = math.floor(tonumber(refs[i]) or -1)
    enc[i] = siI32BETransformed(r - prev)
    prev = r
  end
  return siInterleave(enc, 4)
end

local SI_B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
local function siB64Encode(data)
  local parts = {}
  local n = #data
  local i = 1
  while i <= n do
    local a = string.byte(data, i)
    local b = string.byte(data, i + 1)
    local c = string.byte(data, i + 2)
    local v = a * 65536 + (b or 0) * 256 + (c or 0)
    local i1 = math.floor(v / 262144) % 64
    local i2 = math.floor(v / 4096) % 64
    local i3 = math.floor(v / 64) % 64
    local i4 = v % 64
    parts[#parts + 1] = string.sub(SI_B64, i1 + 1, i1 + 1) .. string.sub(SI_B64, i2 + 1, i2 + 1)
    parts[#parts + 1] = (b == nil) and "=" or string.sub(SI_B64, i3 + 1, i3 + 1)
    parts[#parts + 1] = (c == nil) and "=" or string.sub(SI_B64, i4 + 1, i4 + 1)
    i = i + 3
  end
  return table.concat(parts)
end

-- Component extraction shared by encoders (userdata fields or plain tables).
local function siComp(v, key)
  if v == nil then return nil end
  local x = safeIndex(v, key)
  return x
end

local function siNum(v, def)
  local n = tonumber(v)
  if n == nil then return def or 0 end
  return n
end

local function siVec3(v)
  if type(v) == "table" and v.X == nil and v[1] ~= nil then
    return siNum(v[1]), siNum(v[2]), siNum(v[3])
  end
  return siNum(siComp(v, "X")), siNum(siComp(v, "Y")), siNum(siComp(v, "Z"))
end

local function siVec2(v)
  return siNum(siComp(v, "X")), siNum(siComp(v, "Y"))
end

local function siUDim(v)
  local sc = siComp(v, "Scale")
  local off = siComp(v, "Offset")
  if sc == nil then sc = siComp(v, "XScale") end
  if off == nil then off = siComp(v, "XOffset") end
  return siNum(sc), math.floor(siNum(off))
end

local function siUDim2Parts(v)
  local xs, xo = siUDim(siComp(v, "X"))
  local ys, yo = siUDim(siComp(v, "Y"))
  return xs, ys, xo, yo
end

local function siCFrameComponents(v)
  if type(v) == "table" and type(v.__siCFrame) == "table" then return v.__siCFrame end
  if v ~= nil then
    local ok, comps = pcall(function() return { v:GetComponents() } end)
    if ok and type(comps) == "table" and #comps >= 12 then
      local out = {}
      for i = 1, 12 do out[i] = siNum(comps[i]) end
      return out
    end
    local px, py, pz = siVec3(siComp(v, "Position"))
    local rv = siComp(v, "RightVector")
    local uv = siComp(v, "UpVector")
    local lv = siComp(v, "LookVector")
    if rv ~= nil and uv ~= nil and lv ~= nil then
      local r00, r01, r02 = siVec3(rv)
      local r10, r11, r12 = siVec3(uv)
      local r20, r21, r22 = siVec3(lv)
      -- LookVector is -Z row; rows are Right(+X), Up(+Y), Back(+Z=-Look).
      return { px, py, pz, r00, r01, r02, r10, r11, r12, -r20, -r21, -r22 }
    end
  end
  return { 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1 }
end

local function siEnumNumber(v)
  if type(v) == "number" then return math.floor(v) end
  local val = siComp(v, "Value")
  if type(val) == "number" then return math.floor(val) end
  return 0
end

local function siFacesByte(v)
  if type(v) == "number" then return math.floor(v) % 256 end
  local names = { "Front", "Bottom", "Left", "Back", "Top", "Right" }
  local byte = 0
  local any = false
  for i = 1, #names do
    local f = siComp(v, names[i])
    if type(f) == "boolean" then
      any = true
      if f == true then byte = byte + math.floor(2 ^ (i - 1)) end
    end
  end
  if not any then return nil end
  return byte
end

local function siAxesByte(v)
  if type(v) == "number" then return math.floor(v) % 256 end
  local names = { "X", "Y", "Z" }
  local byte = 0
  local any = false
  for i = 1, #names do
    local f = siComp(v, names[i])
    if type(f) == "boolean" then
      any = true
      if f == true then byte = byte + math.floor(2 ^ (i - 1)) end
    end
  end
  if not any then return nil end
  return byte
end

local function siColor3Bytes255(v)
  local r = siNum(siComp(v, "R"))
  local g = siNum(siComp(v, "G"))
  local b = siNum(siComp(v, "B"))
  local function to255(x)
    if x < 0 then x = 0 end
    if x > 1 then x = 1 end
    return math.floor(x * 255 + 0.5)
  end
  return to255(r), to255(g), to255(b)
end

-- Content (0x22) normalizer (fidelity A1 §3.1): the single dispatch point.
-- Returns a URI string ("" = None). SourceType/Uri field reads happen ONLY
-- under typeof(v)=="Content" (presence-tier typeof proof, scan-gated; no
-- Content value is ever constructed here, and Enum.ContentSourceType is
-- never indexed unguarded -- the pcall-read source type is compared via its
-- .Name). Object/external degrade to None, counted per-value in
-- tier2Deferred.content; unreadable values count typeMismatch. Legacy
-- strings pass verbatim; legacy Int64 numbers >0 become rbxassetid:// URIs.
local function siContentNormalize(v, ctx)
  if type(v) == "string" then return v end
  if type(v) == "number" then
    if v > 0 then return "rbxassetid://" .. tostring(math.floor(v)) end
    return ""
  end
  if typeofSafe(v) == "Content" then
    local okSt, st = pcall(function() return v.SourceType end)
    if not okSt then
      ctx.skipped.typeMismatch = ctx.skipped.typeMismatch + 1
      return ""
    end
    local stName = nil
    if type(st) == "string" then
      stName = st
    elseif st ~= nil then
      local okN, nm = pcall(function() return st.Name end)
      if okN and type(nm) == "string" then stName = nm end
    end
    if stName == "None" then return "" end
    if stName == "Uri" then
      local okU, u = pcall(function() return v.Uri end)
      if okU and type(u) == "string" then return u end
      ctx.skipped.typeMismatch = ctx.skipped.typeMismatch + 1
      return ""
    end
    if stName == "Object" or stName == "External" then
      ctx.skipped.tier2Deferred.content = (ctx.skipped.tier2Deferred.content or 0) + 1
      return ""
    end
    ctx.skipped.typeMismatch = ctx.skipped.typeMismatch + 1
    return ""
  end
  ctx.skipped.typeMismatch = ctx.skipped.typeMismatch + 1
  return ""
end

-- AttributesSerialize blob encoder (fidelity A2 §4): per-instance blob for
-- the PROP "AttributesSerialize" (outer String 0x01, inner LE types per
-- A2 §3). Sorted names; GetAttributes typeof-gated ONCE per export
-- (ctx.attrApi, public API only -- never inst.AttributesSerialize reads);
-- per-attribute strict component reads (snum, NOT siNum's zero-fill);
-- Int64/Content/UniqueId/DateTime and any other unsupported typeof are
-- skipped + counted by typeof, never cast. Zero attributes return ""
-- with no allocation beyond the engine dict. Caps (A2 §4.4): 512 attrs,
-- 1 MiB string-ish values, 4096 sequence keypoints -- all reported.
local function siEncodeAttributes(inst, ctx)
  local detail = ctx.skipped.attributesDetail
  if detail == nil then
    detail = { readFailed = 0, unsupported = {}, invalidName = 0, capped = { count = 0, stringBytes = 0, keypoints = 0 } }
    ctx.skipped.attributesDetail = detail
  end
  local lost = false
  local function snum(x)
    if type(x) == "number" then return x end
    return nil
  end
  local function bumpUnsupported(kind)
    local k = string.gsub(tostringSafe(kind), "[^%w_]", "_")
    if k == "" then k = "unknown" end
    k = string.sub(k, 1, 32)
    detail.unsupported[k] = (detail.unsupported[k] or 0) + 1
    lost = true
  end
  local function enumVal(x)
    if type(x) == "number" then return math.floor(x) end
    local val = snum(siComp(x, "Value"))
    if val ~= nil then return math.floor(val) end
    return nil
  end
  if ctx.attrApi == nil then
    local okGate, gate = pcall(function() return type(safeIndex(inst, "GetAttributes")) == "function" end)
    ctx.attrApi = (okGate and gate == true and siBuffer ~= nil)
  end
  if not ctx.attrApi then
    detail.readFailed = detail.readFailed + 1
    ctx.skipped.attributes = ctx.skipped.attributes + 1
    return ""
  end
  local okDict, dict = pcall(function() return inst:GetAttributes() end)
  if not okDict or type(dict) ~= "table" then
    detail.readFailed = detail.readFailed + 1
    ctx.skipped.attributes = ctx.skipped.attributes + 1
    return ""
  end
  if next(dict) == nil then return "" end
  local keys = {}
  for name in pairs(dict) do
    if type(name) ~= "string" or name == "" then
      detail.invalidName = detail.invalidName + 1
      lost = true
    else
      keys[#keys + 1] = name
    end
  end
  table.sort(keys)
  if #keys > 512 then
    detail.capped.count = detail.capped.count + (#keys - 512)
    lost = true
    for i = #keys, 513, -1 do keys[i] = nil end
  end
  local parts = {}
  local nOk = 0
  for ki = 1, #keys do
    local name = keys[ki]
    local v = dict[name]
    local entry = nil
    local tv = typeofSafe(v)
    if type(v) == "string" then
      if #v > 1048576 then
        detail.capped.stringBytes = detail.capped.stringBytes + 1
        lost = true
      else
        entry = siStrBytes(name) .. string.char(0x02) .. siStrBytes(v)
      end
    elseif type(v) == "boolean" then
      entry = siStrBytes(name) .. string.char(0x03) .. (v and "\1" or "\0")
    elseif type(v) == "number" then
      entry = siStrBytes(name) .. string.char(0x06) .. siF64LE(v)
    elseif tv == "UDim" then
      local sc, off = snum(siComp(v, "Scale")), snum(siComp(v, "Offset"))
      if sc ~= nil and off ~= nil then
        entry = siStrBytes(name) .. string.char(0x09) .. siF32LE(sc) .. siU32LE(math.floor(off))
      else bumpUnsupported(tv) end
    elseif tv == "UDim2" then
      local xs, xo = snum(siComp(siComp(v, "X"), "Scale")), snum(siComp(siComp(v, "X"), "Offset"))
      local ys, yo = snum(siComp(siComp(v, "Y"), "Scale")), snum(siComp(siComp(v, "Y"), "Offset"))
      if xs ~= nil and xo ~= nil and ys ~= nil and yo ~= nil then
        entry = siStrBytes(name) .. string.char(0x0A) .. siF32LE(xs) .. siU32LE(math.floor(xo)) .. siF32LE(ys) .. siU32LE(math.floor(yo))
      else bumpUnsupported(tv) end
    elseif tv == "BrickColor" then
      local num = snum(siComp(v, "Number"))
      if num ~= nil then
        entry = siStrBytes(name) .. string.char(0x0E) .. siU32LE(math.floor(num))
      else bumpUnsupported(tv) end
    elseif tv == "Color3" then
      local r, g, b = snum(siComp(v, "R")), snum(siComp(v, "G")), snum(siComp(v, "B"))
      if r ~= nil and g ~= nil and b ~= nil then
        entry = siStrBytes(name) .. string.char(0x0F) .. siF32LE(r) .. siF32LE(g) .. siF32LE(b)
      else bumpUnsupported(tv) end
    elseif tv == "Vector2" then
      local x, y = snum(siComp(v, "X")), snum(siComp(v, "Y"))
      if x ~= nil and y ~= nil then
        entry = siStrBytes(name) .. string.char(0x10) .. siF32LE(x) .. siF32LE(y)
      else bumpUnsupported(tv) end
    elseif tv == "Vector3" then
      local x, y, z = snum(siComp(v, "X")), snum(siComp(v, "Y")), snum(siComp(v, "Z"))
      if x ~= nil and y ~= nil and z ~= nil then
        entry = siStrBytes(name) .. string.char(0x11) .. siF32LE(x) .. siF32LE(y) .. siF32LE(z)
      else bumpUnsupported(tv) end
    elseif tv == "CFrame" then
      local comps = siCFrameComponents(v)
      local okCf = type(comps) == "table" and #comps >= 12
      if okCf then
        for ci = 1, 12 do if type(comps[ci]) ~= "number" then okCf = false break end end
      end
      if okCf then
        local body = siF32LE(comps[1]) .. siF32LE(comps[2]) .. siF32LE(comps[3]) .. "\0"
        for ci = 4, 12 do body = body .. siF32LE(comps[ci]) end
        entry = siStrBytes(name) .. string.char(0x14) .. body
      else bumpUnsupported(tv) end
    elseif tv == "EnumItem" then
      local okET, etName = pcall(function() return v.EnumType.Name end)
      local evalNum = snum(siComp(v, "Value"))
      if okET and type(etName) == "string" and evalNum ~= nil then
        if #etName > 1048576 then
          detail.capped.stringBytes = detail.capped.stringBytes + 1
          lost = true
        else
          entry = siStrBytes(name) .. string.char(0x15) .. siStrBytes(etName) .. siU32LE(math.floor(evalNum))
        end
      else bumpUnsupported("EnumItem") end
    elseif tv == "NumberSequence" then
      local kps = siComp(v, "Keypoints")
      if type(kps) ~= "table" then
        bumpUnsupported(tv)
      elseif #kps > 4096 then
        detail.capped.keypoints = detail.capped.keypoints + 1
        lost = true
      else
        local bodyParts, okSeq = {}, true
        for j = 1, #kps do
          local env, tim, val = snum(siComp(kps[j], "Envelope")), snum(siComp(kps[j], "Time")), snum(siComp(kps[j], "Value"))
          if env == nil or tim == nil or val == nil then okSeq = false break end
          bodyParts[#bodyParts + 1] = siF32LE(env) .. siF32LE(tim) .. siF32LE(val)
        end
        if okSeq then
          entry = siStrBytes(name) .. string.char(0x17) .. siU32LE(#kps) .. table.concat(bodyParts)
        else bumpUnsupported(tv) end
      end
    elseif tv == "ColorSequence" then
      local kps = siComp(v, "Keypoints")
      if type(kps) ~= "table" then
        bumpUnsupported(tv)
      elseif #kps > 4096 then
        detail.capped.keypoints = detail.capped.keypoints + 1
        lost = true
      else
        local bodyParts, okSeq = {}, true
        for j = 1, #kps do
          local tim = snum(siComp(kps[j], "Time"))
          local cv = siComp(kps[j], "Value")
          local r, g, b = snum(siComp(cv, "R")), snum(siComp(cv, "G")), snum(siComp(cv, "B"))
          if tim == nil or r == nil or g == nil or b == nil then okSeq = false break end
          bodyParts[#bodyParts + 1] = siF32LE(0) .. siF32LE(tim) .. siF32LE(r) .. siF32LE(g) .. siF32LE(b)
        end
        if okSeq then
          entry = siStrBytes(name) .. string.char(0x19) .. siU32LE(#kps) .. table.concat(bodyParts)
        else bumpUnsupported(tv) end
      end
    elseif tv == "NumberRange" then
      local mn, mx = snum(siComp(v, "Min")), snum(siComp(v, "Max"))
      if mn ~= nil and mx ~= nil then
        entry = siStrBytes(name) .. string.char(0x1B) .. siF32LE(mn) .. siF32LE(mx)
      else bumpUnsupported(tv) end
    elseif tv == "Rect" then
      local mnx, mny = snum(siComp(siComp(v, "Min"), "X")), snum(siComp(siComp(v, "Min"), "Y"))
      local mxx, mxy = snum(siComp(siComp(v, "Max"), "X")), snum(siComp(siComp(v, "Max"), "Y"))
      if mnx ~= nil and mny ~= nil and mxx ~= nil and mxy ~= nil then
        entry = siStrBytes(name) .. string.char(0x1C) .. siF32LE(mnx) .. siF32LE(mny) .. siF32LE(mxx) .. siF32LE(mxy)
      else bumpUnsupported(tv) end
    elseif tv == "Font" then
      local fam = siComp(v, "Family")
      local wNum, sNum2 = enumVal(siComp(v, "Weight")), enumVal(siComp(v, "Style"))
      if type(fam) ~= "string" or wNum == nil or sNum2 == nil then
        bumpUnsupported("Font")
      elseif #fam > 1048576 then
        detail.capped.stringBytes = detail.capped.stringBytes + 1
        lost = true
      else
        entry = siStrBytes(name) .. string.char(0x21) .. siU16LE(wNum) .. siU8(sNum2) .. siStrBytes(fam) .. siStrBytes("")
      end
    else
      bumpUnsupported(tv)
    end
    if entry ~= nil then
      parts[#parts + 1] = entry
      nOk = nOk + 1
    end
  end
  if lost then ctx.skipped.attributes = ctx.skipped.attributes + 1 end
  if nOk == 0 then return "" end
  ctx.attrsEncoded = (ctx.attrsEncoded or 0) + nOk
  return siU32LE(nOk) .. table.concat(parts)
end

-- Sentinel for accepted-nil values (types 13/19/1e): Luau arrays cannot
-- hold nil without creating holes that break #values, so nil is normalized
-- to a non-nil zero/sentinel at read time (live-verification root cause).
local SI_ABSENT = { __siAbsent = true }

local function siZeroForType(typeId)
  if typeId == "01" or typeId == "1c" or typeId == "1d" or typeId == "1f" or typeId == "22" then return "" end
  if typeId == "02" then return false end
  if typeId == "03" or typeId == "04" or typeId == "05" or typeId == "0b" or typeId == "12" or typeId == "1b" then return 0 end
  if typeId == "06" then return { Scale = 0, Offset = 0 } end
  if typeId == "07" then return { X = { Scale = 0, Offset = 0 }, Y = { Scale = 0, Offset = 0 } } end
  if typeId == "08" then return { Origin = { X = 0, Y = 0, Z = 0 }, Direction = { X = 0, Y = 0, Z = 0 } } end
  if typeId == "09" or typeId == "0a" then return 0 end
  if typeId == "0c" or typeId == "1a" then return { R = 0, G = 0, B = 0 } end
  if typeId == "0d" then return { X = 0, Y = 0 } end
  if typeId == "0e" or typeId == "14" then return { X = 0, Y = 0, Z = 0 } end
  if typeId == "10" then return { __siCFrame = { 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1 } } end
  if typeId == "13" then return -1 end
  if typeId == "15" or typeId == "16" then return { Keypoints = {} } end
  if typeId == "17" then return { Min = 0, Max = 0 } end
  if typeId == "18" then return { Min = { X = 0, Y = 0 }, Max = { X = 0, Y = 0 } } end
  if typeId == "19" then return false end
  if typeId == "1e" then return SI_ABSENT end
  if typeId == "20" then return { Family = "", Weight = 0, Style = 0 } end
  return ""
end

local function siValueMatches(effectiveTypeId, v)
  if v == nil then
    if effectiveTypeId == "13" or effectiveTypeId == "1e" or effectiveTypeId == "19" then return true end
    return false
  end
  local t = typeofSafe(v)
  if effectiveTypeId == "01" or effectiveTypeId == "1c" or effectiveTypeId == "1d" or effectiveTypeId == "1f" then
    return type(v) == "string" or t == "ContentId" or t == "UniqueId"
  end
  if effectiveTypeId == "02" then return type(v) == "boolean" end
  if effectiveTypeId == "03" or effectiveTypeId == "04" or effectiveTypeId == "05" or effectiveTypeId == "1b" then
    return type(v) == "number"
  end
  if effectiveTypeId == "06" then return t == "UDim" or type(v) == "table" end
  if effectiveTypeId == "07" then return t == "UDim2" or type(v) == "table" end
  if effectiveTypeId == "08" then return t == "Ray" or type(v) == "table" end
  if effectiveTypeId == "09" then return t == "Faces" or type(v) == "number" or siFacesByte(v) ~= nil end
  if effectiveTypeId == "0a" then return t == "Axes" or type(v) == "number" or siAxesByte(v) ~= nil end
  if effectiveTypeId == "0b" then return t == "BrickColor" or type(v) == "number" end
  if effectiveTypeId == "0c" or effectiveTypeId == "1a" then return t == "Color3" or type(v) == "table" end
  if effectiveTypeId == "0d" then return t == "Vector2" or type(v) == "table" end
  if effectiveTypeId == "0e" then return t == "Vector3" or type(v) == "table" end
  if effectiveTypeId == "10" or effectiveTypeId == "1e" then return t == "CFrame" or type(v) == "table" end
  if effectiveTypeId == "12" then return t == "EnumItem" or type(v) == "number" end
  if effectiveTypeId == "13" then return t == "Instance" or type(v) == "number" end
  if effectiveTypeId == "14" then return t == "Vector3int16" or type(v) == "table" end
  if effectiveTypeId == "15" then return t == "NumberSequence" or type(v) == "table" end
  if effectiveTypeId == "16" then return t == "ColorSequence" or type(v) == "table" end
  if effectiveTypeId == "17" then return t == "NumberRange" or type(v) == "table" end
  if effectiveTypeId == "18" then return t == "Rect" or type(v) == "table" end
  if effectiveTypeId == "19" then return t == "PhysicalProperties" or type(v) == "table" or type(v) == "boolean" end
  if effectiveTypeId == "20" then return t == "Font" or type(v) == "table" end
  if effectiveTypeId == "22" then return t == "Content" or type(v) == "string" or type(v) == "number" end
  return false
end

local function siEncodeColumn(typeId, values, ctx)
  local parts = {}
  local function push(s) parts[#parts + 1] = s end
  if typeId == "01" or typeId == "1d" then
    for i = 1, #values do push(siStrBytes(tostringSafe(values[i]))) end
  elseif typeId == "02" then
    for i = 1, #values do push(values[i] == true and "\1" or "\0") end
  elseif typeId == "03" then
    local enc = {}
    for i = 1, #values do enc[i] = siI32BETransformed(siNum(values[i])) end
    push(siInterleave(enc, 4))
  elseif typeId == "04" then
    local enc = {}
    for i = 1, #values do enc[i] = siRobloxF32BE(values[i]) end
    push(siInterleave(enc, 4))
  elseif typeId == "05" then
    for i = 1, #values do push(siF64LE(values[i])) end
  elseif typeId == "06" then
    local scales, offsets = {}, {}
    for i = 1, #values do
      local sc, off = siUDim(values[i])
      scales[i] = siRobloxF32BE(sc)
      offsets[i] = siI32BETransformed(off)
    end
    push(siInterleave(scales, 4))
    push(siInterleave(offsets, 4))
  elseif typeId == "07" then
    local xs, ys, xo, yo = {}, {}, {}, {}
    for i = 1, #values do
      local a, b, c, d = siUDim2Parts(values[i])
      xs[i] = siRobloxF32BE(a)
      ys[i] = siRobloxF32BE(b)
      xo[i] = siI32BETransformed(c)
      yo[i] = siI32BETransformed(d)
    end
    push(siInterleave(xs, 4))
    push(siInterleave(ys, 4))
    push(siInterleave(xo, 4))
    push(siInterleave(yo, 4))
  elseif typeId == "08" then
    for i = 1, #values do
      local ox, oy, oz = siVec3(siComp(values[i], "Origin"))
      local dx, dy, dz = siVec3(siComp(values[i], "Direction"))
      push(siF32LE(ox) .. siF32LE(oy) .. siF32LE(oz) .. siF32LE(dx) .. siF32LE(dy) .. siF32LE(dz))
    end
  elseif typeId == "09" then
    for i = 1, #values do push(siU8(siFacesByte(values[i]) or 0)) end
  elseif typeId == "0a" then
    for i = 1, #values do push(siU8(siAxesByte(values[i]) or 0)) end
  elseif typeId == "0b" then
    local enc = {}
    for i = 1, #values do
      local v = values[i]
      local num = v
      if type(v) ~= "number" then num = siNum(siComp(v, "Number")) end
      enc[i] = siU32BE(num)
    end
    push(siInterleave(enc, 4))
  elseif typeId == "0c" then
    local rs, gs, bs = {}, {}, {}
    for i = 1, #values do
      rs[i] = siRobloxF32BE(siNum(siComp(values[i], "R")))
      gs[i] = siRobloxF32BE(siNum(siComp(values[i], "G")))
      bs[i] = siRobloxF32BE(siNum(siComp(values[i], "B")))
    end
    push(siInterleave(rs, 4))
    push(siInterleave(gs, 4))
    push(siInterleave(bs, 4))
  elseif typeId == "0d" then
    local xs, ys = {}, {}
    for i = 1, #values do
      local x, y = siVec2(values[i])
      xs[i] = siRobloxF32BE(x)
      ys[i] = siRobloxF32BE(y)
    end
    push(siInterleave(xs, 4))
    push(siInterleave(ys, 4))
  elseif typeId == "0e" then
    local xs, ys, zs = {}, {}, {}
    for i = 1, #values do
      local x, y, z = siVec3(values[i])
      xs[i] = siRobloxF32BE(x)
      ys[i] = siRobloxF32BE(y)
      zs[i] = siRobloxF32BE(z)
    end
    push(siInterleave(xs, 4))
    push(siInterleave(ys, 4))
    push(siInterleave(zs, 4))
  elseif typeId == "10" or typeId == "1e" then
    local compsList = {}
    for i = 1, #values do compsList[i] = siCFrameComponents(values[i]) end
    if typeId == "1e" then push("\16") end
    for i = 1, #compsList do
      push("\0")
      for k = 4, 12 do push(siF32LE(compsList[i][k])) end
    end
    local xs, ys, zs = {}, {}, {}
    for i = 1, #compsList do
      xs[i] = siRobloxF32BE(compsList[i][1])
      ys[i] = siRobloxF32BE(compsList[i][2])
      zs[i] = siRobloxF32BE(compsList[i][3])
    end
    push(siInterleave(xs, 4))
    push(siInterleave(ys, 4))
    push(siInterleave(zs, 4))
    if typeId == "1e" then
      push("\2")
      for i = 1, #values do push((values[i] == nil or values[i] == SI_ABSENT) and "\0" or "\1") end
    end
  elseif typeId == "12" then
    local enc = {}
    for i = 1, #values do enc[i] = siU32BE(siEnumNumber(values[i])) end
    push(siInterleave(enc, 4))
  elseif typeId == "13" then
    local refs = {}
    for i = 1, #values do
      local v = values[i]
      if type(v) == "number" then
        refs[i] = math.floor(v)
      elseif v == nil then
        refs[i] = -1
      else
        refs[i] = ctx.refByInst[v]
        if refs[i] == nil then refs[i] = -1 end
      end
    end
    push(siEncodeReferents(refs))
  elseif typeId == "14" then
    for i = 1, #values do
      local x, y, z = siVec3(values[i])
      push(siI16BE(math.floor(x)) .. siI16BE(math.floor(y)) .. siI16BE(math.floor(z)))
    end
  elseif typeId == "15" then
    for i = 1, #values do
      local kps = siComp(values[i], "Keypoints")
      if type(kps) ~= "table" then kps = {} end
      push(siU32LE(#kps))
      for j = 1, #kps do
        push(siF32LE(siNum(siComp(kps[j], "Time"))) .. siF32LE(siNum(siComp(kps[j], "Value"))) .. siF32LE(siNum(siComp(kps[j], "Envelope"))))
      end
    end
  elseif typeId == "16" then
    for i = 1, #values do
      local kps = siComp(values[i], "Keypoints")
      if type(kps) ~= "table" then kps = {} end
      push(siU32LE(#kps))
      for j = 1, #kps do
        local cv = siComp(kps[j], "Value")
        push(siF32LE(siNum(siComp(kps[j], "Time"))) .. siF32LE(siNum(siComp(cv, "R"))) .. siF32LE(siNum(siComp(cv, "G"))) .. siF32LE(siNum(siComp(cv, "B"))) .. siF32LE(siNum(siComp(kps[j], "Envelope"))))
      end
    end
  elseif typeId == "17" then
    for i = 1, #values do
      push(siF32LE(siNum(siComp(values[i], "Min"))) .. siF32LE(siNum(siComp(values[i], "Max"))))
    end
  elseif typeId == "18" then
    local a1, a2, a3, a4 = {}, {}, {}, {}
    for i = 1, #values do
      local mnx, mny = siVec2(siComp(values[i], "Min"))
      local mxx, mxy = siVec2(siComp(values[i], "Max"))
      a1[i] = siRobloxF32BE(mnx)
      a2[i] = siRobloxF32BE(mny)
      a3[i] = siRobloxF32BE(mxx)
      a4[i] = siRobloxF32BE(mxy)
    end
    push(siInterleave(a1, 4))
    push(siInterleave(a2, 4))
    push(siInterleave(a3, 4))
    push(siInterleave(a4, 4))
  elseif typeId == "19" then
    for i = 1, #values do
      local v = values[i]
      if v == nil or v == false then
        push("\0")
      else
        local absorb = siComp(v, "AcousticAbsorption")
        local hasAbsorb = type(absorb) == "number"
        push(siU8(1 + (hasAbsorb and 2 or 0)))
        push(siF32LE(siNum(siComp(v, "Density"))) .. siF32LE(siNum(siComp(v, "Friction"))) .. siF32LE(siNum(siComp(v, "Elasticity"))) .. siF32LE(siNum(siComp(v, "FrictionWeight"))) .. siF32LE(siNum(siComp(v, "ElasticityWeight"))))
        if hasAbsorb then push(siF32LE(absorb)) end
      end
    end
  elseif typeId == "1a" then
    local rs, gs, bs = {}, {}, {}
    for i = 1, #values do
      local r, g, b = siColor3Bytes255(values[i])
      rs[i] = siU8(r)
      gs[i] = siU8(g)
      bs[i] = siU8(b)
    end
    push(table.concat(rs))
    push(table.concat(gs))
    push(table.concat(bs))
  elseif typeId == "1b" then
    local enc = {}
    for i = 1, #values do enc[i] = siI64BETransformed(values[i]) end
    push(siInterleave(enc, 8))
  elseif typeId == "1c" then
    local enc = {}
    for i = 1, #values do
      local s = values[i]
      if type(s) ~= "string" then s = tostringSafe(s) end
      local idx = ctx.sstrIndex[s]
      if idx == nil then idx = 0 end
      enc[i] = siU32BE(idx)
    end
    push(siInterleave(enc, 4))
  elseif typeId == "1f" then
    for i = 1, #values do push(string.rep("\0", 16)) end
  elseif typeId == "20" then
    for i = 1, #values do
      local v = values[i]
      local fam = siComp(v, "Family")
      if type(fam) ~= "string" then fam = tostringSafe(fam) end
      if fam == "<unprintable>" then fam = "" end
      local weight = siEnumNumber(siComp(v, "Weight"))
      local style = siEnumNumber(siComp(v, "Style"))
      if type(siComp(v, "Weight")) == "number" then weight = siComp(v, "Weight") end
      if type(siComp(v, "Style")) == "number" then style = siComp(v, "Style") end
      push(siStrBytes(fam) .. siU16LE(weight) .. siU8(style) .. siStrBytes(""))
    end
  elseif typeId == "22" then
    -- Content column (A1 §2.1): SourceTypes zigzag BE lane-interleaved,
    -- UriCount + URI strings (Uri values only, instance order), then
    -- ObjectCount=0 and ExternalCount=0 (Object values degrade to None
    -- upstream in siContentNormalize, counted per-value there).
    local trans, uris = {}, {}
    for i = 1, #values do
      local s = values[i]
      if type(s) ~= "string" then s = "" end
      trans[i] = siI32BETransformed(s == "" and 0 or 1)
      if s ~= "" then uris[#uris + 1] = s end
    end
    local head = siInterleave(trans, 4) .. siU32LE(#uris)
    push(head)
    for i = 1, #uris do push(siStrBytes(uris[i])) end
    push(siU32LE(0))
    push(siU32LE(0))
  else
    for i = 1, #values do push(siStrBytes("")) end
  end
  return table.concat(parts)
end

local function siLooksLikeDecompileError(s)
  if type(s) ~= "string" then return true end
  local t = string.lower(trimString(s))
  if t == "" then return true end
  if string.sub(t, 1, 7) == "-- error" then return true end
  if string.sub(t, 1, 6) == "error:" then return true end
  if string.find(t, "failed to decompile", 1, true) ~= nil then return true end
  local firstLine = string.match(t, "^[^\n]*") or t
  if string.sub(firstLine, 1, 2) == "--" then
    local hasDecompile = string.find(firstLine, "decompile", 1, true) ~= nil
    local hasFail = string.find(firstLine, "fail", 1, true) ~= nil
      or string.find(firstLine, "http 4", 1, true) ~= nil
      or string.find(firstLine, "http 5", 1, true) ~= nil
    if hasDecompile and hasFail then return true end
  end
  return false
end

local function siScriptPlaceholder(reason, className, inst)
  local path = ""
  local okP, p = pcall(function() return instancePath(inst) end)
  if okP and type(p) == "string" then path = p end
  -- Header-injection sanitize (A2 §2.3): an instance name containing
  -- "]]" or a newline would terminate the block comment early.
  local function cleanField(s)
    s = tostring(s or "")
    s = string.gsub(s, "\r", " ")
    s = string.gsub(s, "\n", " ")
    s = string.gsub(s, "%]%]", "] ]")
    return s
  end
  return "--[[\n  saveinstance: source unavailable (reason=" .. cleanField(reason) .. ")\n  class=" .. cleanField(className) .. " path=" .. cleanField(path) .. "\n]]"
end

-- Decompiler attribution swap (user requirement): strip up to the first
-- 3 leading COMMENT lines that match decompiler-attribution patterns, then
-- prepend our own header. Non-comment first lines and code are
-- never touched; sources without matching headers just gain ours.
local SI_SOURCE_HEADER = "-- Decompiled by Roblox-MCP (github.com/Code-Leafy/Roblox-MCP, MIT)\n"
local SI_DECOMPILER_PATTERNS = {
  "decompiled", "frost", "synapse", "krnl", "fluxus",
  "delta", "solara", "wave", "codex", "instrumentality",
}
local function siSwapDecompilerHeader(src)
  if type(src) ~= "string" then return src end
  local rest = src
  for _ = 1, 3 do
    local nl = string.find(rest, "\n", 1, true)
    local line = nl ~= nil and string.sub(rest, 1, nl - 1) or rest
    local trimmed = string.match(line, "^%s*(.*)$") or line
    if string.sub(trimmed, 1, 2) ~= "--" then break end
    if string.sub(trimmed, 1, 4) == "--[[" then break end
    local lower = string.lower(trimmed)
    local hit = string.find(lower, "decompiled", 1, true) ~= nil
      or string.match(lower, "in [%d%.]+s") ~= nil
    if not hit then
      for pi = 1, #SI_DECOMPILER_PATTERNS do
        if string.find(lower, SI_DECOMPILER_PATTERNS[pi], 1, true) ~= nil then
          hit = true
          break
        end
      end
    end
    if not hit then break end
    if nl == nil then return SI_SOURCE_HEADER end
    rest = string.sub(rest, nl + 1)
  end
  return SI_SOURCE_HEADER .. rest
end

local function siCaptureScript(inst, className, ctx)
  ctx.scripts.total = ctx.scripts.total + 1
  local function placeholder(reason)
    ctx.scripts.placeholders[reason] = (ctx.scripts.placeholders[reason] or 0) + 1
    if reason == "server_only" then ctx.scripts.serverAbsent = ctx.scripts.serverAbsent + 1 end
    -- Split timeout reasons (A3 §1.5): timeoutsByReason counts instances
    -- by final reason here, the single counting point for every
    -- placeholder emitted below (plain or embedded).
    if ctx.scripts.timeoutsByReason ~= nil then
      if reason == "decompile_timeout_budget_exhausted" then
        ctx.scripts.timeoutsByReason.budget_exhausted = (ctx.scripts.timeoutsByReason.budget_exhausted or 0) + 1
      elseif reason == "decompile_timeout_alloc_exceeded" then
        ctx.scripts.timeoutsByReason.alloc_exceeded = (ctx.scripts.timeoutsByReason.alloc_exceeded or 0) + 1
      elseif reason == "decompile_timeout_orphan_gate" then
        ctx.scripts.timeoutsByReason.orphan_gate = (ctx.scripts.timeoutsByReason.orphan_gate or 0) + 1
      elseif reason == "decompile_timeout_race" then
        ctx.scripts.timeoutsByReason.race = (ctx.scripts.timeoutsByReason.race or 0) + 1
      end
    end
    return siScriptPlaceholder(reason, className, inst), "placeholder"
  end
  if ctx.noscripts then return placeholder("noscripts") end
  -- Hash-keyed decompile dedupe (B1, bounded; stall-fixed): identical
  -- scripts in a 44,864-module collection decompile ONCE per unique
  -- source. Key = scan-gated getscripthash, else crypt.hash over
  -- getscriptbytecode output, else nil (no dedupe). STALL FIX: the key
  -- computation itself is raced with a bounded timeout in a spawned
  -- thread (a synchronous getscripthash/getscriptbytecode hang froze
  -- the column with no slice ticks); timed-out threads are registered
  -- as orphans. A3 §1.2: key/fetch races and decompile races use
  -- SEPARATE orphan pools (cap 4 each) so neither can close the other
  -- gate; the decompile gate drain-waits (bounded, A3 §1.1) instead of
  -- placeholder-skipping, and both cache stages run before any gate.
  -- Cache eviction drops the oldest half instead of clearing all
  -- (clear-all thrashed below the clone working set).
  local capturedBc = nil
  local capturedBcLen = nil
  local function orphanPoolFor(pool)
    if pool == "key" then
      if ctx.scriptOrphansKey == nil then ctx.scriptOrphansKey = {} end
      return ctx.scriptOrphansKey
    end
    if ctx.scriptOrphansDecompile == nil then ctx.scriptOrphansDecompile = {} end
    return ctx.scriptOrphansDecompile
  end
  local function pruneOrphans(pool)
    local orphans = orphanPoolFor(pool)
    local alive = 0
    for i = 1, #orphans do
      if not orphans[i].done then
        alive = alive + 1
        orphans[alive] = orphans[i]
      end
    end
    for i = alive + 1, #orphans do orphans[i] = nil end
    -- Episode tracking (A3 §1.1): first >=cap observation opens an
    -- episode (decompile-pool transitions count orphanGateEpisodes);
    -- dropping below cap clears it.
    if ctx.orphanEpisodeSinceMs == nil then ctx.orphanEpisodeSinceMs = {} end
    local poolName = (pool == "key") and "key" or "decompile"
    if alive >= 4 then
      if ctx.orphanEpisodeSinceMs[poolName] == nil then
        ctx.orphanEpisodeSinceMs[poolName] = osClockMs()
        if poolName == "decompile" and ctx.scripts ~= nil then
          ctx.scripts.orphanGateEpisodes = (ctx.scripts.orphanGateEpisodes or 0) + 1
        end
      end
    else
      ctx.orphanEpisodeSinceMs[poolName] = nil
    end
    return alive
  end
  local function raceSpawn(fn, timeoutMs, pool)
    -- Returns (finished, packedResults) ; on timeout the child keeps
    -- running as a tracked orphan in its pool (done observed via state).
    local state = { done = false, packed = nil }
    local started = spawnThread(function()
      state.packed = packResults(pcall(fn))
      state.done = true
    end)
    if not started then return false, nil, state end
    local deadline = osClockMs() + timeoutMs
    while not state.done and osClockMs() < deadline do
      ctx.yieldSlice()
    end
    if not state.done then
      local orphans = orphanPoolFor(pool)
      orphans[#orphans + 1] = state
      if ctx.scripts ~= nil then
        if pool == "key" then
          ctx.scripts.orphanPeakKey = math.max(ctx.scripts.orphanPeakKey or 0, #orphans)
        else
          ctx.scripts.orphanPeakDecompile = math.max(ctx.scripts.orphanPeakDecompile or 0, #orphans)
        end
      end
      return false, nil, state
    end
    return true, state.packed, state
  end
  local function drainWait(pool)
    -- Bounded drain-wait (A3 §1.1): 500ms per capture, 5000ms per
    -- continuous gate-closed episode, drainBudgetRemainingMs per export
    -- (<=120000, 20% of the effective budget), 250ms hard-budget reserve.
    -- Returns true when the pool is below cap. Waited time is deducted
    -- from the export drain budget whenever the loop iterated.
    if pruneOrphans(pool) < 4 then return true end
    local poolName = (pool == "key") and "key" or "decompile"
    if (ctx.drainBudgetRemainingMs or 0) <= 0 then
      if ctx.drainBudgetCounted == nil then ctx.drainBudgetCounted = {} end
      local epSince = ctx.orphanEpisodeSinceMs[poolName]
      if ctx.drainBudgetCounted[poolName] ~= epSince then
        ctx.drainBudgetCounted[poolName] = epSince
        ctx.scripts.drainBudgetExhaustedEpisodes = (ctx.scripts.drainBudgetExhaustedEpisodes or 0) + 1
      end
      return false
    end
    local now0 = osClockMs()
    local episodeSince = ctx.orphanEpisodeSinceMs[poolName] or now0
    local deadline = math.min(now0 + 500, episodeSince + 5000, now0 + (ctx.drainBudgetRemainingMs or 0), (ctx.startMs or 0) + (ctx.timeBudgetMs or 0) - 250)
    local waitStartMs = now0
    local iterated = false
    while pruneOrphans(pool) >= 4 and osClockMs() < deadline do
      iterated = true
      ctx.yieldSlice()
    end
    if iterated then
      local waitedMs = osClockMs() - waitStartMs
      ctx.drainBudgetRemainingMs = (ctx.drainBudgetRemainingMs or 0) - waitedMs
      ctx.scripts.drainWaits = (ctx.scripts.drainWaits or 0) + 1
      ctx.scripts.drainWaitMsTotal = (ctx.scripts.drainWaitMsTotal or 0) + waitedMs
      ctx.scripts.drainWaitMsMax = math.max(ctx.scripts.drainWaitMsMax or 0, waitedMs)
    end
    return pruneOrphans(pool) < 4
  end
  local function computeBcMd5(bc)
    -- md5 hex of bytecode via probe-proven crypt.hash (A2 §3.5): accepts
    -- a 32-hex result or a 16-raw-byte result (normalized to hex); the
    -- (bc, "md5") shape is tried first, then the no-algo default shape.
    if type(bc) ~= "string" or bc == "" then return nil end
    if ctx.cryptHashFn == nil or not ctx.cryptHashWorks then return nil end
    local okH, h = pcall(ctx.cryptHashFn, bc, "md5")
    if not (okH and type(h) == "string" and h ~= "") then
      local okH2, h2 = pcall(ctx.cryptHashFn, bc)
      if okH2 and type(h2) == "string" and h2 ~= "" then h = h2 else h = nil end
    end
    if type(h) ~= "string" then return nil end
    if #h == 32 and string.match(h, "^[0-9a-fA-F]+$") ~= nil then return string.lower(h) end
    if #h == 16 then
      local parts = {}
      for i = 1, 16 do parts[i] = string.format("%02x", string.byte(h, i)) end
      return table.concat(parts)
    end
    return nil
  end
  local function sampleDecompileDuration(ms)
    if ctx.decompileDurationsMs == nil then ctx.decompileDurationsMs = {} end
    ctx.decompileDurationsMs[#ctx.decompileDurationsMs + 1] = math.floor(ms)
  end
  local function captureBcOnce()
    -- Capture bytecode exactly once per capture (A3 §2.2): reuse the key
    -- race's retained fetch when present; else one raced
    -- getscriptbytecode on the KEY pool (250ms, skipped at pool >= 4).
    -- Presence is not callable: the fetch is pcall-wrapped and proven by
    -- a string result with length > 0 (probe-once ctx.bytecodeFnWorks).
    if capturedBc ~= nil then return true end
    if ctx.bytecodeFn == nil then
      ctx.scripts.bytecodeCaptureUnavailable = (ctx.scripts.bytecodeCaptureUnavailable or 0) + 1
      return false
    end
    if pruneOrphans("key") >= 4 then
      ctx.scripts.bytecodeSkippedOrphanGate = (ctx.scripts.bytecodeSkippedOrphanGate or 0) + 1
      return false
    end
    local finishedBc, packedBc = raceSpawn(function()
      local okBc, bc = pcall(ctx.bytecodeFn, inst)
      if not okBc or type(bc) ~= "string" or #bc == 0 then return nil end
      return bc
    end, 250, "key")
    if not finishedBc then
      ctx.scripts.bytecodeFetchTimeouts = (ctx.scripts.bytecodeFetchTimeouts or 0) + 1
      return false
    end
    if packedBc ~= nil and packedBc[1] == true and type(packedBc[2]) == "string" and #packedBc[2] > 0 then
      capturedBc = packedBc[2]
      capturedBcLen = #capturedBc
      ctx.bytecodeFnWorks = true
      return true
    end
    ctx.scripts.bytecodeCaptureUnavailable = (ctx.scripts.bytecodeCaptureUnavailable or 0) + 1
    return false
  end
  local function siEmbedBcPlaceholder(reason)
    -- Embedded-bytecode placeholder (A2 §2/§5, exact roblox-mcp-bc-b64/v1
    -- contract): base64 body wrapped at 76 chars (alphabet has no "]",
    -- so the block comment can never terminate early), md5+len header
    -- for host-side verify-before-trust extraction. Caller guarantees
    -- ctx.saveBytecode; embed also requires remainingMs > 0 and a
    -- probe-proven md5. Separate bounded b64 cache keyed by md5hex --
    -- never ctx.scriptDedupe (32MiB source cache must not thrash).
    if not ctx.saveBytecode then return nil end
    if capturedBc == nil then return nil end
    local remainingMsNow = (ctx.timeBudgetMs or 0) - (osClockMs() - (ctx.startMs or osClockMs()))
    if remainingMsNow <= 0 then
      ctx.scripts.bytecodeSkippedBudget = (ctx.scripts.bytecodeSkippedBudget or 0) + 1
      return nil
    end
    local md5hex = computeBcMd5(capturedBc)
    if md5hex == nil then
      ctx.scripts.bytecodeCaptureUnavailable = (ctx.scripts.bytecodeCaptureUnavailable or 0) + 1
      return nil
    end
    if ctx.bcB64Cache == nil then ctx.bcB64Cache = {} end
    local b64 = ctx.bcB64Cache[md5hex]
    if b64 ~= nil then
      ctx.scripts.bytecodeDedupeHits = (ctx.scripts.bytecodeDedupeHits or 0) + 1
    else
      if ctx.bcB64Fn == nil then return nil end
      local encStartMs = osClockMs()
      local okE, enc = pcall(ctx.bcB64Fn, capturedBc)
      ctx.scripts.bytecodeEncodeMs = (ctx.scripts.bytecodeEncodeMs or 0) + (osClockMs() - encStartMs)
      if not okE or type(enc) ~= "string" then
        ctx.scripts.bytecodeEncodeFailures = (ctx.scripts.bytecodeEncodeFailures or 0) + 1
        return nil
      end
      b64 = enc
      ctx.bcB64Cache[md5hex] = b64
      if ctx.bcB64Order == nil then ctx.bcB64Order = {} end
      ctx.bcB64Order[#ctx.bcB64Order + 1] = md5hex
      local cachedCount = #ctx.bcB64Order - (ctx.bcB64Head or 1) + 1
      if cachedCount >= 8192 then
        local dropTo = (ctx.bcB64Head or 1) + math.floor(cachedCount / 2)
        for oi = (ctx.bcB64Head or 1), dropTo - 1 do
          local victim = ctx.bcB64Order[oi]
          if victim ~= nil and victim ~= md5hex then ctx.bcB64Cache[victim] = nil end
        end
        ctx.bcB64Head = dropTo
      end
      ctx.scripts.bytecodeCaptured = (ctx.scripts.bytecodeCaptured or 0) + 1
      ctx.scripts.bytecodeBytes = (ctx.scripts.bytecodeBytes or 0) + #capturedBc
    end
    local path = ""
    local okP, p = pcall(function() return instancePath(inst) end)
    if okP and type(p) == "string" then path = p end
    local function cleanField(s)
      s = tostring(s or "")
      s = string.gsub(s, "\r", " ")
      s = string.gsub(s, "\n", " ")
      s = string.gsub(s, "%]%]", "] ]")
      return s
    end
    local bodyParts = {}
    for bi = 1, #b64, 76 do
      bodyParts[#bodyParts + 1] = string.sub(b64, bi, bi + 75)
    end
    ctx.scripts.bytecodeInstances = (ctx.scripts.bytecodeInstances or 0) + 1
    return "--[[\n  saveinstance: source unavailable (reason=" .. cleanField(reason) .. ")\n  class=" .. cleanField(className) .. " path=" .. cleanField(path) .. "\n  bytecode-format: roblox-mcp-bc-b64/v1\n  bytecode-hash-alg: md5\n  bytecode-hash: b:" .. md5hex .. "\n  bytecode-len: " .. tostring(#capturedBc) .. "\n  bytecode-data:\n" .. table.concat(bodyParts, "\n") .. "\n]]"
  end
  local function negativeStore(key, entry)
    -- Negative cache (A3 §1.4 + live-retention fix): reason + bc hash/len
    -- metadata, plus OPTIONAL retained bytecode bytes (entry.bc) so clones
    -- of a failed unique embed without refetching. Bounds: per-entry
    -- #bc <= 262144 retained (larger kept metadata-only), retained total
    -- ctx.scriptNegativeBcBytes <= 33554432 across the 8192-entry cache;
    -- oldest-half eviction releases retained bytes. Separate from the
    -- 32MiB source cache so failures can never evict real sources.
    if ctx.scriptNegative == nil then ctx.scriptNegative = {} end
    if ctx.scriptNegativeOrder == nil then ctx.scriptNegativeOrder = {} end
    local oldEntry = ctx.scriptNegative[key]
    if oldEntry ~= nil and type(oldEntry.bc) == "string" then
      ctx.scriptNegativeBcBytes = math.max(0, (ctx.scriptNegativeBcBytes or 0) - #oldEntry.bc)
    end
    if ctx.scriptNegative[key] == nil then
      ctx.scriptNegativeOrder[#ctx.scriptNegativeOrder + 1] = key
      local cachedCount = #ctx.scriptNegativeOrder - (ctx.scriptNegativeHead or 1) + 1
      if cachedCount >= 8192 then
        local dropTo = (ctx.scriptNegativeHead or 1) + math.floor(cachedCount / 2)
        for oi = (ctx.scriptNegativeHead or 1), dropTo - 1 do
          local victim = ctx.scriptNegativeOrder[oi]
          if victim ~= nil then
            local victimEntry = ctx.scriptNegative[victim]
            if victimEntry ~= nil and type(victimEntry.bc) == "string" then
              ctx.scriptNegativeBcBytes = math.max(0, (ctx.scriptNegativeBcBytes or 0) - #victimEntry.bc)
            end
            ctx.scriptNegative[victim] = nil
          end
        end
        ctx.scriptNegativeHead = dropTo
      end
    end
    if type(entry.bc) == "string" and entry.bc ~= "" and #entry.bc <= 262144 then
      if (ctx.scriptNegativeBcBytes or 0) + #entry.bc > 33554432 then
        entry.bc = nil
      else
        ctx.scriptNegativeBcBytes = (ctx.scriptNegativeBcBytes or 0) + #entry.bc
      end
    else
      entry.bc = nil
    end
    ctx.scriptNegative[key] = entry
    ctx.scripts.negativeStores = (ctx.scripts.negativeStores or 0) + 1
  end
  local function emitFailurePlaceholder(reason)
    -- Capture-before-placeholder for every failure exit (live fix for the
    -- orphan_gate embed gap, si-18063175): when embed is armed, capture
    -- bytecode once via the raced key-pool fetch and embed BEFORE the
    -- plain placeholder is returned -- including drain-exhausted gate
    -- exits, where the decompile pool is full but the key pool is
    -- independent. Skips counted distinctly: budget (remainingMs<=0,
    -- no time to capture), capture unavailable/timeout/gate (in
    -- captureBcOnce), encode failure (in siEmbedBcPlaceholder).
    local text, kind = placeholder(reason)
    if not ctx.saveBytecode then return text, kind end
    local remainingNow = (ctx.timeBudgetMs or 0) - (osClockMs() - (ctx.startMs or osClockMs()))
    if remainingNow <= 0 then
      ctx.scripts.bytecodeSkippedBudget = (ctx.scripts.bytecodeSkippedBudget or 0) + 1
      return text, kind
    end
    if capturedBc == nil then captureBcOnce() end
    if capturedBc == nil then return text, kind end
    local embText = siEmbedBcPlaceholder(reason)
    if embText ~= nil then return embText, "placeholder" end
    return text, kind
  end
  local dedupeKey = nil
  if ctx.scriptHashFn ~= nil or (ctx.bytecodeFn ~= nil and ctx.cryptHashFn ~= nil) then
    local keyTimeoutMs = math.min(250, ctx.perScriptTimeoutMs or SI_DEFAULT_SCRIPT_TIMEOUT_MS)
    -- Key stage (A3 §1.2): races on the KEY pool only. At key-pool >= 4
    -- the key is simply nil (keySkippedOrphanGate) -- never a placeholder
    -- from this stage, and decompile orphans can no longer deny the
    -- cache lookup. The bytecode+hash fallback's bc0 is RETAINED in
    -- capturedBc for template verify, the retry ladder, and embedding.
    if pruneOrphans("key") >= 4 then
      ctx.scripts.keySkippedOrphanGate = (ctx.scripts.keySkippedOrphanGate or 0) + 1
    else
      local finished, packedKey = raceSpawn(function()
        if ctx.scriptHashFn ~= nil then
          local okH, h = pcall(ctx.scriptHashFn, inst)
          if okH and (type(h) == "string" or type(h) == "number") and tostring(h) ~= "" then
            return "h:" .. tostring(h), nil
          end
        end
        if ctx.bytecodeFn ~= nil and ctx.cryptHashFn ~= nil then
          local okBc0, bc0 = pcall(ctx.bytecodeFn, inst)
          if okBc0 and type(bc0) == "string" and #bc0 > 0 then
            local okH2, h2 = pcall(ctx.cryptHashFn, bc0, "md5")
            if not (okH2 and type(h2) == "string" and h2 ~= "") then
              local okH3, h3 = pcall(ctx.cryptHashFn, bc0)
              if okH3 and type(h3) == "string" and h3 ~= "" then h2 = h3 else h2 = nil end
            end
            if type(h2) == "string" and h2 ~= "" then return "b:" .. h2, bc0 end
          end
        end
        return nil, nil
      end, keyTimeoutMs, "key")
      if not finished then
        ctx.scripts.keyRaceTimeouts = (ctx.scripts.keyRaceTimeouts or 0) + 1
      elseif packedKey ~= nil and packedKey[1] == true and type(packedKey[2]) == "string" then
        dedupeKey = packedKey[2]
        if type(packedKey[3]) == "string" and #packedKey[3] > 0 then
          capturedBc = packedKey[3]
          capturedBcLen = #capturedBc
          ctx.bytecodeFnWorks = true
        end
      end
    end
  end
  if dedupeKey ~= nil and ctx.scriptDedupe ~= nil then
    local cachedSrc = ctx.scriptDedupe[dedupeKey]
    if cachedSrc ~= nil then
      ctx.scripts.decompiled = ctx.scripts.decompiled + 1
      ctx.scripts.dedupHits = (ctx.scripts.dedupHits or 0) + 1
      return cachedSrc, "decompiled"
    end
  end
  -- Negative-cache hit (A3 §1.4): a clone of a known-failed unique
  -- regenerates its per-instance placeholder with the stored reason and
  -- NO decompile race (one key race + at most one bytecode refetch for
  -- embedding). Runs before template/budget/gate stages, so a closed
  -- decompile gate can never placeholder a known-failed clone either.
  if dedupeKey ~= nil and ctx.scriptNegative ~= nil then
    local negEntry = ctx.scriptNegative[dedupeKey]
    if negEntry ~= nil then
      ctx.scripts.negativeHits = (ctx.scripts.negativeHits or 0) + 1
      local negText, negKind = placeholder(negEntry.reason)
      if ctx.saveBytecode then
        -- Reuse bytecode retained in the negative entry (bounded, see
        -- negativeStore) when its hash verifies; else refetch once.
        if capturedBc == nil and type(negEntry.bc) == "string" and negEntry.bc ~= "" then
          local retainedMd5 = computeBcMd5(negEntry.bc)
          if negEntry.bcHash == nil or retainedMd5 == nil or retainedMd5 == negEntry.bcHash then
            capturedBc = negEntry.bc
            capturedBcLen = #capturedBc
          end
        end
        if capturedBc == nil then captureBcOnce() end
        if capturedBc ~= nil then
          local negMd5 = computeBcMd5(capturedBc)
          if negEntry.bcHash ~= nil and negMd5 ~= nil and negMd5 ~= negEntry.bcHash then
            ctx.scripts.bytecodeFetchTimeouts = (ctx.scripts.bytecodeFetchTimeouts or 0) + 1
          else
            local embText = siEmbedBcPlaceholder(negEntry.reason)
            if embText ~= nil then return embText, "placeholder" end
          end
        end
      end
      return negText, negKind
    end
  end
  -- Template dedupe (placeholder fix): per-player clones share a relative
  -- path under their Player ancestor (e.g. PlayerScripts/.../Abilities.X),
  -- while getscripthash keys may be unique per clone and bytecode+hash
  -- keying per instance is costly. Cheap key FIRST: relative path under
  -- Player/root + class + name (no executor calls to build it). Reuse is
  -- verified cheaply against a raced bytecode fetch (length, plus md5
  -- when crypt.hash is proven); mismatch decompiles separately and marks
  -- the template unsafe. Cache shares the bounded dedupe table (32MiB,
  -- oldest-first eviction -- no wholesale clear on the clone path).
  local function siTemplateKeyFor()
    local parts = {}
    local cur = inst
    for _ = 1, 8 do
      local parent = instanceParent(cur)
      if parent == nil then break end
      if instanceClass(parent) == "Player" then break end
      if ctx.rootInst ~= nil and parent == ctx.rootInst then break end
      table.insert(parts, 1, instanceName(cur))
      cur = parent
    end
    if #parts == 0 then parts[1] = instanceName(inst) end
    return className .. "|" .. table.concat(parts, "/")
  end
  local function siFetchBcIdentity()
    -- Reuse bytecode retained by the key race (A3 §1.2) instead of
    -- refetching; otherwise one raced fetch on the KEY pool (250ms,
    -- skipped at pool >= 4 -> templateSkippedOrphanGate, no drain).
    if capturedBc ~= nil then return capturedBcLen, computeBcMd5(capturedBc) end
    if ctx.bytecodeFn == nil then return nil, nil end
    if pruneOrphans("key") >= 4 then
      ctx.scripts.templateSkippedOrphanGate = (ctx.scripts.templateSkippedOrphanGate or 0) + 1
      return nil, nil
    end
    local finishedBc, packedBc = raceSpawn(function()
      local okBc, bc = pcall(ctx.bytecodeFn, inst)
      if not okBc or type(bc) ~= "string" then return nil, nil end
      local h = nil
      if ctx.cryptHashWorks and ctx.cryptHashFn ~= nil then
        local okH, hv = pcall(ctx.cryptHashFn, bc, "md5")
        if okH and type(hv) == "string" and hv ~= "" then h = hv end
        if type(h) == "string" and #h == 16 then
          local hp = {}
          for hi = 1, 16 do hp[hi] = string.format("%02x", string.byte(h, hi)) end
          h = table.concat(hp)
        elseif type(h) == "string" and #h == 32 then
          h = string.lower(h)
        end
      end
      return #bc, h
    end, 250, "key")
    if finishedBc and packedBc ~= nil and packedBc[1] == true then
      return packedBc[2], packedBc[3]
    end
    return nil, nil
  end
  local templateKey = siTemplateKeyFor()
  local templateCacheKey = "t:" .. templateKey
  local candBcLen, candBcHash = nil, nil
  if ctx.scriptDedupe ~= nil and ctx.scriptTemplateMeta ~= nil
    and not (ctx.scriptTemplateUnsafe ~= nil and ctx.scriptTemplateUnsafe[templateKey]) then
    local meta = ctx.scriptTemplateMeta[templateKey]
    local cachedTpl = ctx.scriptDedupe[templateCacheKey]
    if meta ~= nil and cachedTpl ~= nil then
      -- Template demotion (A3 §1.9): place-root singletons (99.97% at
      -- place scale) skip the stage entirely; the second sighting of a
      -- key engages verification. Verify is MANDATORY-HASH: the old
      -- length-only pass (either hash nil) is abolished.
      if ctx.scriptTemplateSeen == nil then ctx.scriptTemplateSeen = {} end
      ctx.scriptTemplateSeen[templateKey] = (ctx.scriptTemplateSeen[templateKey] or 0) + 1
      local templateSeenCount = ctx.scriptTemplateSeen[templateKey]
      if ctx.isPlace and templateSeenCount < 2 then
        ctx.scripts.templateSkippedDemoted = (ctx.scripts.templateSkippedDemoted or 0) + 1
      else
        candBcLen, candBcHash = siFetchBcIdentity()
        if candBcLen ~= nil and meta.bcHash ~= nil and candBcHash ~= nil and candBcHash == meta.bcHash then
          ctx.scripts.decompiled = ctx.scripts.decompiled + 1
          ctx.scripts.templateHits = (ctx.scripts.templateHits or 0) + 1
          return cachedTpl, "decompiled"
        end
        if candBcLen ~= nil then
          if ctx.scriptTemplateUnsafe == nil then ctx.scriptTemplateUnsafe = {} end
          ctx.scriptTemplateUnsafe[templateKey] = true
        end
      end
    end
  end
  -- Per-script timeout budget allocation (A3 §1.6): fair-share allocMs
  -- over the attempt-based estimator; rung-1 cap1 = min(1000, callerCap)
  -- floor when allocMs is below it -- a smaller caller cap always wins
  -- (the old max(200, allocMs) override silently raised sub-200ms caps
  -- and replaced 3000ms caller caps with 200ms at place scale), and a
  -- known-large (>64KiB captured) script gets a 2000ms floor when the
  -- caller cap allows. Cache stages above already ran, so budget/gate
  -- placeholders here can never deny a cache-servable clone.
  local callerCap = ctx.perScriptTimeoutMs or SI_DEFAULT_SCRIPT_TIMEOUT_MS
  local cap1 = callerCap
  do
    local remainingMs = (ctx.timeBudgetMs or 0) - (osClockMs() - (ctx.startMs or osClockMs()))
    local remainingScripts = (ctx.expectedScripts or 0) - ctx.scripts.total + 1
    if remainingScripts < 1 then remainingScripts = 1 end
    -- Allocate by estimated UNIQUE remaining sources (observed attempted
    -- ratio, A3 §1.7), not instances or successes: a failure streak can
    -- no longer collapse the ratio and inflate the cap to 3000ms/script.
    local captures = ctx.scripts.total or 1
    local ratio = 1
    if captures > 16 then
      ratio = (ctx.scripts.attempted or 0) / captures
      if ratio < 0.02 then ratio = 0.02 end
      if ratio > 1 then ratio = 1 end
    end
    local remainingUniques = math.max(1, math.floor(remainingScripts * ratio))
    if remainingMs <= 0 then
      if className == "Script" then return placeholder("server_only") end
      return emitFailurePlaceholder("decompile_timeout_budget_exhausted")
    end
    local allocMs = math.floor(remainingMs / remainingUniques)
    local floor1 = math.min(1000, callerCap)
    if allocMs < floor1 then cap1 = floor1 else cap1 = math.min(allocMs, callerCap) end
    if capturedBcLen ~= nil and capturedBcLen > 65536 then
      cap1 = math.min(math.max(cap1, 2000), callerCap)
    end
    if remainingMs < cap1 then
      if className == "Script" then return placeholder("server_only") end
      return emitFailurePlaceholder("decompile_timeout_alloc_exceeded")
    end
  end
  if not drainWait("decompile") then
    if className == "Script" then return placeholder("server_only") end
    return emitFailurePlaceholder("decompile_timeout_orphan_gate")
  end
  -- Attempt-based estimator (A3 §1.7): count distinct attempted uniques
  -- BEFORE rung 1 spawns -- once per first-seen dedupeKey, once per
  -- keyless capture (no set possible; conservative).
  if dedupeKey ~= nil then
    if ctx.scriptAttemptedKeys == nil then ctx.scriptAttemptedKeys = {} end
    if not ctx.scriptAttemptedKeys[dedupeKey] then
      ctx.scriptAttemptedKeys[dedupeKey] = true
      ctx.scripts.attempted = (ctx.scripts.attempted or 0) + 1
    end
  else
    ctx.scripts.attempted = (ctx.scripts.attempted or 0) + 1
  end
  local decompileFn = ctx.decompileFn
  if decompileFn ~= nil then
    -- Retry ladder (A3 §2.2): rung1 decompile(inst) at cap1; on TIMEOUT
    -- only, capture bytecode once, then rung2 at 1s->3s ceiling and
    -- rung3 at min(callerCap, 10s) when the caller cap unlocks them,
    -- each gated on remainingMs > cap and a successful drain-wait.
    -- A race that FINISHES with error/non-string/error-string is final
    -- (decompile_failed, no further rungs). Bytecode overload honesty:
    -- decompile(bytecode) is per-executor variance, never assumed -- a
    -- rung-2/3 bytecode-mode race finishing <50ms with error/string
    -- increments bytecodeRetryUnsupported; at 3 the breaker flips the
    -- export to decompile(inst) for all later attempts. A timeout in
    -- bytecode-mode proves nothing and does not trip the breaker.
    local cap2 = 0
    if callerCap > 1000 then cap2 = math.min(3000, callerCap) end
    local cap3 = 0
    if callerCap > 3000 then cap3 = math.min(callerCap, 10000) end
    local rungCaps = { cap1, cap2, cap3 }
    local packed = nil
    local succeeded = false
    local finalReason = nil
    local finalStoreNegative = true
    for rung = 1, 3 do
      local rungCap = rungCaps[rung]
      if rungCap <= 0 then
        if rung == 1 then finalReason = "decompile_timeout_race" end
        break
      end
      if rung > 1 then
        local remainingNow = (ctx.timeBudgetMs or 0) - (osClockMs() - (ctx.startMs or osClockMs()))
        if remainingNow <= rungCap then
          finalReason = "decompile_timeout_alloc_exceeded"
          finalStoreNegative = false
          break
        end
        if not drainWait("decompile") then
          finalReason = "decompile_timeout_orphan_gate"
          finalStoreNegative = false
          break
        end
      end
      local useBc = false
      local decompileArg = inst
      if rung > 1 and capturedBc ~= nil and not ctx.bcRetryUnsupported then
        useBc = true
        decompileArg = capturedBc
      end
      if useBc then ctx.scripts.bytecodeRetryAttempts = (ctx.scripts.bytecodeRetryAttempts or 0) + 1 end
      ctx.scripts.attemptsTotal = (ctx.scripts.attemptsTotal or 0) + 1
      if ctx.scripts.attemptsByRung ~= nil then
        ctx.scripts.attemptsByRung[rung] = (ctx.scripts.attemptsByRung[rung] or 0) + 1
      end
      local raceStartMs = osClockMs()
      local finished, packedRung = raceSpawn(function()
        return decompileFn(decompileArg)
      end, rungCap, "decompile")
      if finished then
        local raceDurMs = osClockMs() - raceStartMs
        sampleDecompileDuration(raceDurMs)
        if packedRung ~= nil and packedRung[1] == true and type(packedRung[2]) == "string" and not siLooksLikeDecompileError(packedRung[2]) then
          if ctx.scripts.successesByRung ~= nil then
            ctx.scripts.successesByRung[rung] = (ctx.scripts.successesByRung[rung] or 0) + 1
          end
          if useBc then
            ctx.scripts.bytecodeRetrySuccess = (ctx.scripts.bytecodeRetrySuccess or 0) + 1
          end
          packed = packedRung
          succeeded = true
          break
        end
        if useBc and raceDurMs < 50 then
          ctx.scripts.bytecodeRetryUnsupported = (ctx.scripts.bytecodeRetryUnsupported or 0) + 1
          if ctx.scripts.bytecodeRetryUnsupported >= 3 then ctx.bcRetryUnsupported = true end
        end
        finalReason = "decompile_failed"
        break
      end
      ctx.decompileCensoredTimeouts = (ctx.decompileCensoredTimeouts or 0) + 1
      finalReason = "decompile_timeout_race"
      if rung == 1 then captureBcOnce() end
    end
    if succeeded and packed ~= nil then
      ctx.scripts.decompiled = ctx.scripts.decompiled + 1
      ctx.scripts.uniquesSeen = (ctx.scripts.uniquesSeen or 0) + 1
      local srcOut = siSwapDecompilerHeader(packed[2])
      -- Shared bounded cache (hash + template entries), 32MiB cap sized
      -- to the unique working set (~3.3k uniques/11.7MB live-measured),
      -- oldest-first eviction via insertion-order head pointer: never
      -- wholesale-clear on the clone path.
      local function siStoreCache(cacheKey)
        local capBytes = 33554432
        if #srcOut > capBytes then return end
        if ctx.scriptDedupe[cacheKey] == nil then
          if ctx.scriptDedupeOrder == nil then ctx.scriptDedupeOrder = {} end
          ctx.scriptDedupeOrder[#ctx.scriptDedupeOrder + 1] = cacheKey
          ctx.scriptDedupeBytes = (ctx.scriptDedupeBytes or 0) + #srcOut
        end
        ctx.scriptDedupe[cacheKey] = srcOut
        while (ctx.scriptDedupeBytes or 0) > capBytes do
          local head = ctx.scriptDedupeHead or 1
          local victim = ctx.scriptDedupeOrder[head]
          if victim == nil then break end
          ctx.scriptDedupeHead = head + 1
          local vlen = ctx.scriptDedupe[victim]
          if vlen ~= nil and victim ~= cacheKey then
            ctx.scriptDedupeBytes = ctx.scriptDedupeBytes - #vlen
            ctx.scriptDedupe[victim] = nil
            if string.sub(victim, 1, 2) == "t:" and ctx.scriptTemplateMeta ~= nil then
              ctx.scriptTemplateMeta[string.sub(victim, 3)] = nil
            end
          end
        end
      end
      if dedupeKey ~= nil and ctx.scriptDedupe ~= nil then
        siStoreCache(dedupeKey)
      end
      if ctx.scriptDedupe ~= nil and not (ctx.scriptTemplateUnsafe ~= nil and ctx.scriptTemplateUnsafe[templateKey]) then
        local storeBcLen, storeBcHash = candBcLen, candBcHash
        if storeBcLen == nil then
          storeBcLen, storeBcHash = siFetchBcIdentity()
        end
        -- Mandatory-hash store (A3 §1.9): template meta/cache entries are
        -- written only when a bytecode hash was proven this capture.
        if type(storeBcLen) == "number" and storeBcLen > 0 and storeBcHash ~= nil then
          if ctx.scriptTemplateMeta == nil then ctx.scriptTemplateMeta = {} end
          ctx.scriptTemplateMeta[templateKey] = { bcLen = storeBcLen, bcHash = storeBcHash }
          siStoreCache(templateCacheKey)
        end
      end
      return srcOut, "decompiled"
    end
    -- Final failure: negative-store (hash-keyed only; gate/alloc stops
    -- store nothing so the next clone retries fresh), then embed
    -- bytecode when saveBytecodeIfNoDecompile opted in (A3 §1.10) --
    -- this is the path that makes the old :10941 flag inertness gone:
    -- embed works WITH a decompiler present, on failure only.
    -- bytecodeMode's raw-bytecode-as-Source path below is unchanged and
    -- remains the only counter for scripts.bytecodeStored.
    if finalReason == nil then finalReason = "decompile_timeout_race" end
    if className == "Script" and (finalReason == "decompile_failed" or finalReason == "decompile_timeout_alloc_exceeded" or finalReason == "decompile_timeout_orphan_gate") then
      return placeholder("server_only")
    end
    local finalText, finalKind = emitFailurePlaceholder(finalReason)
    if finalStoreNegative then
      if dedupeKey ~= nil then
        local retainBc = nil
        if ctx.saveBytecode then retainBc = capturedBc end
        negativeStore(dedupeKey, { reason = finalReason, bcHash = computeBcMd5(capturedBc), bcLen = capturedBcLen, bc = retainBc })
      else
        ctx.scripts.negativeSkippedNoKey = (ctx.scripts.negativeSkippedNoKey or 0) + 1
      end
    end
    return finalText, finalKind
  end
  if ctx.bytecodeMode and ctx.bytecodeFn ~= nil then
    local okBc, bc = pcall(ctx.bytecodeFn, inst)
    if okBc and type(bc) == "string" then
      ctx.scripts.bytecodeStored = ctx.scripts.bytecodeStored + 1
      return bc, "bytecode"
    end
    if className == "Script" then return placeholder("server_only") end
    return emitFailurePlaceholder("decompile_failed")
  end
  if className == "Script" then return placeholder("server_only") end
  return emitFailurePlaceholder("decompile_unavailable")
end

-- GENERATED from rojo-rbx/rbx-dom@9b2a1d286a23f997e2f106b66132842b02408275 database.json + patches/*.yml (MIT, The Rojo Developers) by scripts/gen-saveinstance-db.mjs — do not edit by hand. See attribution.md.
-- Compact subset: {[class]={service,superclass,{{serial,typeHex,readName?,hidden?},...ownProps}}} Tier0/1 + services + ancestors; superclass chain merged at load.
local SI_DB={
["AccountService"]={1,"Instance",{}},
["AchievementService"]={1,"Instance",{}},
["ActivityHistoryEventService"]={1,"Instance",{}},
["AdGui"]={0,"SurfaceGuiBase",{{"AdShape","12"},{"EnableVideoAds","02"},{"FallbackImageContent","22"}}},
["AdService"]={1,"Instance",{}},
["AlignOrientation"]={0,"Constraint",{{"AlignType","12"},{"CFrame","10"},{"MaxAngularVelocity","04"},{"MaxTorque","04"},{"Mode","12"},{"PrimaryAxisOnly","02"},{"ReactionTorqueEnabled","02"},{"Responsiveness","04"},{"RigidityEnabled","02"}}},
["AlignPosition"]={0,"Constraint",{{"ApplyAtCenterOfMass","02"},{"ForceLimitMode","12"},{"ForceRelativeTo","12"},{"MaxAxesForce","0e"},{"MaxForce","04"},{"MaxVelocity","04"},{"Mode","12"},{"Position","0e"},{"ReactionForceEnabled","02"},{"Responsiveness","04"},{"RigidityEnabled","02"}}},
["AnalyticsService"]={1,"Instance",{{"ApiKey","01"}}},
["AngularVelocity"]={0,"Constraint",{{"AngularVelocity","0e"},{"MaxTorque","04"},{"ReactionTorqueEnabled","02"},{"RelativeTo","12"}}},
["AnimatedImageService"]={1,"Instance",{}},
["Animation"]={0,"Instance",{{"AnimationContent","22"}}},
["AnimationClipProvider"]={1,"Instance",{}},
["AnimationConstraint"]={0,"Constraint",{{"AngularDamping","04"},{"AngularStrength","04"},{"IsKinematic","02"},{"LinearDamping","04"},{"LinearStrength","04"},{"MaxForce","04"},{"MaxTorque","04"},{"Transform","10"}}},
["AnimationFromVideoCreatorService"]={1,"Instance",{}},
["AnimationFromVideoCreatorStudioService"]={1,"Instance",{}},
["Animator"]={0,"Instance",{{"PreferLodEnabled","02"}}},
["AnnotationsService"]={1,"Instance",{}},
["AppAgeSignalsService"]={1,"Instance",{}},
["AppLifecycleObserverService"]={1,"Instance",{}},
["AppRatingPromptService"]={1,"Instance",{}},
["AppStorageService"]={1,"LocalStorageService",{}},
["AppUpdateService"]={1,"Instance",{}},
["AssetCounterService"]={1,"Instance",{}},
["AssetDeliveryProxy"]={1,"Instance",{{"Interface","01"},{"Port","03"},{"StartServer","02"}}},
["AssetImportService"]={1,"Instance",{}},
["AssetManagerService"]={1,"Instance",{}},
["AssetQualityService"]={1,"Instance",{}},
["AssetService"]={1,"Instance",{{"AllowInsertFreeAssets","02"}}},
["Atmosphere"]={0,"Instance",{{"Color","0c"},{"Decay","0c"},{"Density","04"},{"Glare","04"},{"Haze","04"},{"Offset","04"},{"StartDistance","04"}}},
["Attachment"]={0,"Instance",{{"CFrame","10"},{"Visible","02"}}},
["AudioFocusService"]={1,"Instance",{}},
["AuroraScript"]={0,"LuaSourceContainer",{{"AuroraScriptBindingsSerialize","01",1},{"EnableCulling","02"},{"EnableLOD","02"},{"LODCriticality","03"},{"Priority","03"},{"Source","01"}}},
["AuroraScriptService"]={1,"Instance",{}},
["AuroraService"]={1,"Instance",{{"HashRoundingPoint","05"},{"IgnoreRotation","02"},{"LockStepIdOffset","02"},{"RollbackOffset","03"}}},
["AuthService"]={1,"Instance",{}},
["AvatarChatService"]={1,"Instance",{}},
["AvatarCreationService"]={1,"Instance",{}},
["AvatarEditorService"]={1,"Instance",{}},
["AvatarImportService"]={1,"Instance",{}},
["AvatarSettings"]={1,"Instance",{{"RulesSchemaVersion","03"}}},
["BackendReplicatedStorage"]={1,"Instance",{}},
["BackendServerScriptService"]={1,"Instance",{}},
["BackendServerStorage"]={1,"Instance",{}},
["BadgeService"]={1,"Instance",{}},
["BallSocketConstraint"]={0,"Constraint",{{"LimitsEnabled","02"},{"MaxFrictionTorqueXml","04",1},{"Radius","04"},{"Restitution","04"},{"TwistLimitsEnabled","02"},{"TwistLowerAngle","04"},{"TwistUpperAngle","04"},{"UpperAngle","04"}}},
["BasePart"]={0,"PVInstance",{{"Anchored","02"},{"AudioCanCollide","02"},{"BackParamA","04",1},{"BackParamB","04",1},{"BackSurface","12"},{"BackSurfaceInput","12",1},{"BottomParamA","04",1},{"BottomParamB","04",1},{"BottomSurface","12"},{"BottomSurfaceInput","12",1},{"CFrame","10"},{"CanCollide","02"},{"CanQuery","02"},{"CanTouch","02"},{"CastShadow","02"},{"CollisionGroup","01"},{"CollisionGroupId","03"},{"CustomPhysicalProperties","19"},{"EnableFluidForces","02"},{"FrontParamA","04",1},{"FrontParamB","04",1},{"FrontSurface","12"},{"FrontSurfaceInput","12",1},{"LeftParamA","04",1},{"LeftParamB","04",1},{"LeftSurface","12"},{"LeftSurfaceInput","12",1},{"Locked","02"},{"Massless","02"},{"Material","12"},{"MaterialVariantSerialized","01","MaterialVariant"},{"PivotOffset","10"},{"Reflectance","04"},{"RightParamA","04",1},{"RightParamB","04",1},{"RightSurface","12"},{"RightSurfaceInput","12",1},{"RootPriority","03"},{"RotVelocity","0e",1},{"size","0e","Size"},{"TopParamA","04",1},{"TopParamB","04",1},{"TopSurface","12"},{"TopSurfaceInput","12",1},{"Transparency","04"},{"Velocity","0e",1},{"Color","1a","Color3uint8",1}}},
["BasePlayerGui"]={0,"Instance",{}},
["BaseScript"]={0,"LuaSourceContainer",{{"Disabled","02"},{"LinkedSource","01"},{"RunContext","12"}}},
["Beam"]={0,"Instance",{{"Attachment0","13"},{"Attachment1","13"},{"Brightness","04"},{"Color","16"},{"CurveSize0","04"},{"CurveSize1","04"},{"Enabled","02"},{"FaceCamera","02"},{"LightEmission","04"},{"LightInfluence","04"},{"Segments","03"},{"TextureContent","22"},{"TextureLength","04"},{"TextureMode","12"},{"TextureSpeed","04"},{"Transparency","15"},{"Width0","04"},{"Width1","04"},{"ZOffset","04"}}},
["BillboardGui"]={0,"LayerCollector",{{"Active","02"},{"Adornee","13"},{"AlwaysOnTop","02"},{"Brightness","04"},{"ClipsDescendants","02"},{"DistanceLowerLimit","04"},{"DistanceUpperLimit","04"},{"ExtentsOffset","0e"},{"ExtentsOffsetWorldSpace","0e"},{"LightInfluence","04"},{"MaxDistance","04"},{"PlayerToHideFrom","13"},{"Size","07"},{"SizeOffset","0d"},{"StudsOffset","0e"},{"StudsOffsetWorldSpace","0e"}}},
["BinaryStringValue"]={0,"ValueBase",{{"Value","01",1}}},
["BloomEffect"]={0,"PostEffect",{{"Intensity","04"},{"Size","04"},{"Threshold","04"}}},
["BlurEffect"]={0,"PostEffect",{{"Size","04"}}},
["Bone"]={0,"Attachment",{}},
["BoolValue"]={0,"ValueBase",{{"Value","02"}}},
["BranchService"]={1,"Instance",{{"MergeSessionBlob","01",1}}},
["BrickColorValue"]={0,"ValueBase",{{"Value","0b"}}},
["BrowserService"]={1,"Instance",{}},
["BugReporterService"]={1,"Instance",{}},
["CFrameValue"]={0,"ValueBase",{{"Value","10"}}},
["CSGDictionaryService"]={1,"FlyweightService",{}},
["CacheableContentProvider"]={1,"Instance",{}},
["CallingService"]={1,"Instance",{}},
["CalloutService"]={1,"Instance",{}},
["Camera"]={0,"PVInstance",{{"CFrame","10"},{"CameraSubject","13"},{"CameraType","12"},{"FieldOfView","04"},{"FieldOfViewMode","12"},{"Focus","10"},{"HeadLocked","02"},{"HeadScale","04"},{"OrthographicMode","12"},{"OrthographicSize","04"},{"ProjectionType","12"},{"VRTiltAndRollEnabled","02"},{"ViewStretch","04"}}},
["CanvasGroup"]={0,"GuiObject",{{"GroupColor3","0c"},{"GroupTransparency","04"}}},
["CaptureService"]={1,"Instance",{}},
["ChangeHistoryService"]={1,"Instance",{}},
["ChangeHistoryStreamingService"]={1,"Instance",{}},
["Chat"]={1,"Instance",{{"BubbleChatEnabled","02"},{"IsAutoMigrated","02",1},{"LoadDefaultChat","02"}}},
["ClientStorageService"]={1,"Instance",{}},
["CloudCRUDService"]={1,"Instance",{}},
["CloudClientService"]={1,"Instance",{{"RobloxRealityFilterEnabled","02"}}},
["CloudExecutionService"]={1,"Instance",{}},
["ClusterPacketCache"]={1,"Instance",{}},
["CollaboratorsService"]={1,"Instance",{}},
["CollectionService"]={1,"Instance",{}},
["Color3Value"]={0,"ValueBase",{{"Value","0c"}}},
["ColorCorrectionEffect"]={0,"PostEffect",{{"Brightness","04"},{"ColorLutContent","22"},{"ColorLutIntensity","04"},{"Contrast","04"},{"Saturation","04"},{"TintColor","0c"}}},
["ColorGradingEffect"]={0,"PostEffect",{{"TonemapperPreset","12"}}},
["CommerceService"]={1,"Instance",{}},
["ComputeFunctionEditingService"]={1,"Instance",{}},
["ComputeFunctionService"]={1,"Instance",{}},
["ConfigService"]={1,"Instance",{}},
["ConfigureServerService"]={1,"Instance",{}},
["ConnectivityService"]={1,"Instance",{}},
["Constraint"]={0,"Instance",{{"Attachment0","13"},{"Attachment1","13"},{"Color","0b"},{"Enabled","02"},{"Visible","02"}}},
["ContentProvider"]={1,"Instance",{}},
["ContextActionService"]={1,"Instance",{}},
["ControllerService"]={1,"Instance",{}},
["CookiesService"]={1,"Instance",{}},
["CoreGui"]={1,"BasePlayerGui",{{"SelectionImageObject","13"}}},
["CoreGuiConfiguration"]={1,"Instance",{{"CapturesViewConfiguration","13"},{"PlayerListConfiguration","13"},{"SelfViewConfiguration","13"}}},
["CorePackages"]={1,"Instance",{}},
["CoreScript"]={0,"BaseScript",{}},
["CoreScriptDebuggingManagerHelper"]={1,"Instance",{}},
["CoreScriptSyncService"]={1,"Instance",{}},
["CornerWedgePart"]={0,"BasePart",{}},
["CreationDBService"]={1,"Instance",{}},
["CreatorStoreService"]={1,"Instance",{}},
["CrossDMCommandService"]={1,"Instance",{}},
["CrossDMScriptChangeListener"]={1,"Instance",{}},
["CylindricalConstraint"]={0,"SlidingBallConstraint",{{"AngularActuatorType","12"},{"AngularLimitsEnabled","02"},{"AngularResponsiveness","04"},{"AngularRestitution","04"},{"AngularSpeed","04"},{"AngularVelocity","04"},{"InclinationAngle","04"},{"LowerAngle","04"},{"MotorMaxAngularAcceleration","04"},{"MotorMaxTorque","04"},{"RotationAxisVisible","02"},{"ServoMaxTorque","04"},{"SoftlockAngularServoUponReachingTarget","02"},{"TargetAngle","04"},{"UpperAngle","04"}}},
["DataModel"]={0,"ServiceProvider",{}},
["DataModelChangeLogService"]={1,"Instance",{}},
["DataStoreService"]={1,"Instance",{{"AutomaticRetry","02"},{"LegacyNamingScheme","02",1}}},
["Debris"]={1,"Instance",{{"MaxItems","03"}}},
["DebugSettings"]={1,"Instance",{{"IsScriptStackTracingEnabled","02"},{"ReportSoundWarnings","02"},{"TickCountPreciseOverride","12"}}},
["DebuggablePluginWatcher"]={1,"Instance",{}},
["DebuggerConnectionManager"]={1,"Instance",{{"Timeout","05",1}}},
["DebuggerManager"]={1,"Instance",{}},
["DebuggerUIService"]={1,"Instance",{}},
["Decal"]={0,"FaceInstance",{{"AutoLocalize","02"},{"Color3","0c"},{"EmissiveMaskContent","22"},{"EmissiveStrength","04"},{"EmissiveTint","0c"},{"MetalnessMapContent","22"},{"NormalMapContent","22"},{"ResampleMode","12"},{"Rotation","04"},{"RoughnessMapContent","22"},{"TextureContent","22"},{"TexturePackContent","22"},{"TexturePackMetadata","01",1},{"Transparency","04"},{"UVOffset","0d"},{"UVScale","0d"},{"ZIndex","03"}}},
["DeferredAssetManagerService"]={1,"Instance",{{"JoiningPlaceId","1b"},{"JoiningUniverseId","1b"},{"PregameLoadingScreenOnly","02"}}},
["DepthOfFieldEffect"]={0,"PostEffect",{{"FarIntensity","04"},{"FocusDistance","04"},{"InFocusRadius","04"},{"NearIntensity","04"}}},
["DesignFoundationsService"]={1,"Instance",{}},
["DeviceDisplayService"]={1,"Instance",{}},
["DeviceIdService"]={1,"Instance",{}},
["DockWidgetPluginGui"]={0,"PluginGui",{}},
["DoubleConstrainedValue"]={0,"ValueBase",{{"MaxValue","05"},{"MinValue","05"},{"value","05",1}}},
["DraftsService"]={1,"Instance",{}},
["DraggerService"]={1,"Instance",{}},
["DynamicRotate"]={0,"JointInstance",{{"BaseAngle","04"}}},
["EditableService"]={1,"Instance",{}},
["EditorSourceService"]={1,"Instance",{}},
["EncodingService"]={1,"Instance",{}},
["EventIngestService"]={1,"Instance",{}},
["ExampleV2Service"]={1,"Instance",{}},
["ExperienceAuthService"]={1,"Instance",{}},
["ExperienceNotificationService"]={1,"Instance",{}},
["ExperienceService"]={1,"Instance",{}},
["ExperienceStateCaptureService"]={1,"Instance",{}},
["ExperienceStateRecordingService"]={1,"Instance",{}},
["ExplorerServiceVisibilityService"]={1,"Instance",{}},
["ExternalIdentityService"]={1,"Instance",{}},
["FaceAnimatorService"]={1,"Instance",{}},
["FaceInstance"]={0,"Instance",{{"Face","12"}}},
["FacialAgeEstimationService"]={1,"Instance",{}},
["FacialAnimationRecordingService"]={1,"Instance",{}},
["FacialAnimationStreamingServiceV2"]={1,"Instance",{{"ServiceState","03",1}}},
["FeatureMatchingService"]={1,"Instance",{}},
["FeatureRestrictionManager"]={1,"Instance",{}},
["FileManagerService"]={1,"Instance",{}},
["FilePickerService"]={1,"Instance",{}},
["FileSyncReplicationService"]={1,"Instance",{}},
["Fire"]={0,"Instance",{{"Color","0c"},{"Enabled","02"},{"heat_xml","04","Heat"},{"SecondaryColor","0c"},{"size_xml","04","Size"},{"TimeScale","04"}}},
["FlagStand"]={0,"Part",{{"TeamColor","0b"}}},
["FlagStandService"]={1,"Instance",{}},
["FlyweightService"]={1,"Instance",{}},
["Folder"]={0,"Instance",{{"ExplorerIconContent","22"},{"IconTint","0c"}}},
["FormFactorPart"]={0,"BasePart",{{"formFactorRaw","12","FormFactor"}}},
["Frame"]={0,"GuiObject",{{"Style","12"}}},
["FriendService"]={1,"Instance",{}},
["FriendsCallingService"]={1,"Instance",{}},
["GameDownloaderService"]={1,"Instance",{}},
["GamePassService"]={1,"Instance",{}},
["GameSettings"]={1,"Instance",{{"VideoCaptureEnabled","02"}}},
["GamepadService"]={1,"Instance",{{"GamepadCursorEnabled","02"}}},
["GeneratedFolder"]={0,"Folder",{}},
["GenerationService"]={1,"Instance",{}},
["GenericChallengeService"]={1,"Instance",{}},
["Geometry"]={1,"Instance",{}},
["GeometryService"]={1,"Instance",{}},
["Glue"]={0,"JointInstance",{{"F0","0e"},{"F1","0e"},{"F2","0e"},{"F3","0e"}}},
["GongService"]={1,"Instance",{}},
["GroupService"]={1,"Instance",{}},
["GuiBase"]={0,"Instance",{}},
["GuiBase2d"]={0,"GuiBase",{{"AutoLocalize","02"},{"RootLocalizationTable","13"},{"SelectionBehaviorDown","12"},{"SelectionBehaviorLeft","12"},{"SelectionBehaviorRight","12"},{"SelectionBehaviorUp","12"},{"SelectionGroup","02"}}},
["GuiButton"]={0,"GuiObject",{{"AutoButtonColor","02"},{"HoverHapticEffect","13"},{"Modal","02"},{"PressHapticEffect","13"},{"Selected","02"},{"Style","12"}}},
["GuiLabel"]={0,"GuiObject",{}},
["GuiMain"]={0,"ScreenGui",{}},
["GuiObject"]={0,"GuiBase2d",{{"Active","02"},{"AnchorPoint","0d"},{"AutomaticSize","12"},{"BackgroundColor3","0c"},{"BackgroundTransparency","04"},{"BorderColor3","0c"},{"BorderMode","12"},{"BorderSizePixel","03"},{"ClipsDescendants","02"},{"Draggable","02"},{"Interactable","02"},{"LayoutOrder","03"},{"NextSelectionDown","13"},{"NextSelectionLeft","13"},{"NextSelectionRight","13"},{"NextSelectionUp","13"},{"Position","07"},{"Rotation","04"},{"Selectable","02"},{"SelectionImageObject","13"},{"SelectionOrder","03"},{"Sink","12",1},{"Size","07"},{"SizeConstraint","12"},{"Visible","02"},{"ZIndex","03"}}},
["GuiService"]={1,"Instance",{{"AutoSelectGuiEnabled","02"},{"DisplayScalingMode","12",1},{"GuiNavigationEnabled","02"},{"SelectedObject","13"}}},
["GuidRegistryService"]={1,"Instance",{}},
["HSRDataContentProvider"]={1,"CacheableContentProvider",{}},
["HapticService"]={1,"Instance",{}},
["HarmonyService"]={1,"Instance",{}},
["HeapProfilerService"]={1,"Instance",{}},
["HeatmapQueryService"]={1,"Instance",{}},
["HeatmapService"]={1,"Instance",{}},
["HeightmapImporterService"]={1,"Instance",{}},
["HiddenPlayerService"]={1,"Instance",{}},
["HingeConstraint"]={0,"Constraint",{{"ActuatorType","12"},{"AngularResponsiveness","04"},{"AngularSpeed","04"},{"AngularVelocity","04"},{"LimitsEnabled","02"},{"LowerAngle","04"},{"MotorMaxAcceleration","04"},{"MotorMaxTorque","04"},{"Radius","04"},{"Restitution","04"},{"ServoMaxTorque","04"},{"SoftlockServoUponReachingTarget","02"},{"TargetAngle","04"},{"UpperAngle","04"}}},
["Hopper"]={1,"Instance",{}},
["HttpRbxApiService"]={1,"Instance",{}},
["HttpService"]={1,"Instance",{{"HttpEnabled","02"}}},
["Humanoid"]={0,"Instance",{{"AutoJumpEnabled","02"},{"AutoRotate","02"},{"AutomaticScalingEnabled","02"},{"BreakJointsOnDeath","02"},{"CollisionType","12"},{"DisplayDistanceType","12"},{"DisplayName","01"},{"EvaluateStateMachine","02"},{"HealthDisplayDistance","04"},{"HealthDisplayType","12"},{"Health_XML","04",1},{"HipHeight","04"},{"InternalBodyScale","0e",1},{"InternalHeadScale","04",1},{"JumpHeight","04"},{"JumpPower","04"},{"MaxHealth","04"},{"MaxSlopeAngle","04"},{"NameDisplayDistance","04"},{"NameOcclusion","12"},{"RequiresNeck","02"},{"RigType","12"},{"UseJumpPower","02"},{"WalkSpeed","04"}}},
["ILegacyStudioBridge"]={1,"Instance",{}},
["IXPService"]={1,"Instance",{}},
["ImageButton"]={0,"GuiButton",{{"HoverImageContent","22"},{"ImageColor3","0c"},{"ImageContent","22"},{"ImageRectOffset","0d"},{"ImageRectSize","0d"},{"ImageTransparency","04"},{"PressedImageContent","22"},{"ResampleMode","12"},{"ScaleType","12"},{"SliceCenter","18"},{"SliceScale","04"},{"TileSize","07"}}},
["ImageLabel"]={0,"GuiLabel",{{"ImageColor3","0c"},{"ImageContent","22"},{"ImageRectOffset","0d"},{"ImageRectSize","0d"},{"ImageTransparency","04"},{"ResampleMode","12"},{"ScaleType","12"},{"SliceCenter","18"},{"SliceScale","04"},{"TileSize","07"}}},
["ImageScreenCaptureService"]={1,"Instance",{}},
["IncrementalPatchBuilder"]={1,"Instance",{{"AddPathsToBundle","02"},{"BuildDebouncePeriod","05"},{"HighCompression","02"},{"SerializePatch","02"},{"UseFileLevelCompressionInsteadOfChunk","02"},{"ZstdCompression","02"}}},
["InputActionLabel"]={0,"GuiObject",{{"FontFace","20"},{"ImageColor3","0c"},{"ImageTransparency","04"},{"InputAction","13"},{"TextColor3","0c"},{"TextSize","04"},{"TextTransparency","04"},{"TextWrapped","02"},{"TextXAlignment","12"},{"TextYAlignment","12"}}},
["InputDebugService"]={1,"Instance",{}},
["InputReplayService"]={1,"Instance",{}},
["InsertService"]={1,"Instance",{{"AllowInsertFreeModels","02"}}},
["Instance"]={0,"Object",{{"archivable","02","Archivable"},{"HistoryId","1f",1},{"Name","01"},{"DefinesCapabilities","02","Sandboxed"},{"SourceAssetId","1b",1},{"UniqueId","1f"}}},
["InstanceExtensionsService"]={1,"Instance",{}},
["InstanceFileSyncService"]={1,"Instance",{}},
["InstanceRegistryService"]={1,"Instance",{}},
["IntConstrainedValue"]={0,"ValueBase",{{"MaxValue","1b"},{"MinValue","1b"},{"value","1b",1}}},
["IntValue"]={0,"ValueBase",{{"Value","1b"}}},
["IntegrityService"]={1,"Instance",{}},
["IntentService"]={1,"Instance",{}},
["InternalMessagingService"]={1,"Instance",{}},
["InternalMessagingServiceVerifier"]={1,"Instance",{}},
["InternalSyncService"]={1,"Instance",{}},
["IntersectOperation"]={0,"PartOperation",{}},
["JointInstance"]={0,"Instance",{{"C0","10"},{"C1","10"},{"Enabled","02"},{"Part0","13"},{"Part1","13"}}},
["JointsService"]={1,"Instance",{}},
["KeyboardService"]={1,"Instance",{}},
["KeyframeSequenceProvider"]={1,"Instance",{}},
["LanguageService"]={1,"Instance",{}},
["LayerCollector"]={0,"GuiBase2d",{{"Enabled","02"},{"InputSinkEnabled","12"},{"ResetOnSpawn","02"},{"ZIndexBehavior","12"}}},
["LegacyStudioBridge"]={1,"ILegacyStudioBridge",{}},
["Light"]={0,"Instance",{{"Brightness","04"},{"Color","0c"},{"Enabled","02"},{"Shadows","02"}}},
["Lighting"]={1,"Instance",{{"Ambient","0c"},{"AmbientOcclusionIntensity","04"},{"Brightness","04"},{"ClockTime","04"},{"ColorShift_Bottom","0c"},{"ColorShift_Top","0c"},{"EnvironmentDiffuseScale","04"},{"EnvironmentSpecularScale","04"},{"ExposureCompensation","04"},{"ExtendLightRangeTo120","12",1},{"FogColor","0c"},{"FogEnd","04"},{"FogStart","04"},{"GeographicLatitude","04"},{"GlobalShadows","02"},{"LightAttenuationMode","12"},{"LightingStyle","12"},{"OutdoorAmbient","0c"},{"Outlines","02"},{"PrioritizeLightingQuality","02"},{"ShadowSoftness","04"},{"Technology","12"},{"TimeOfDay","01"}}},
["LineForce"]={0,"Constraint",{{"ApplyAtCenterOfMass","02"},{"InverseSquareLaw","02"},{"Magnitude","04"},{"MaxForce","04"},{"ReactionForceEnabled","02"}}},
["LinearVelocity"]={0,"Constraint",{{"ForceLimitMode","12"},{"ForceLimitsEnabled","02"},{"LineDirection","0e"},{"LineVelocity","04"},{"MaxAxesForce","0e"},{"MaxForce","04"},{"MaxPlanarAxesForce","0d"},{"PlaneVelocity","0d"},{"PrimaryTangentAxis","0e"},{"ReactionForceEnabled","02"},{"RelativeTo","12"},{"SecondaryTangentAxis","0e"},{"VectorVelocity","0e"},{"VelocityConstraintMode","12"}}},
["LinkedInstanceService"]={1,"Instance",{}},
["LinkingService"]={1,"Instance",{}},
["LiveScriptingService"]={1,"Instance",{}},
["LiveSyncService"]={1,"Instance",{}},
["LoadedFileService"]={1,"Instance",{}},
["LocalScript"]={0,"Script",{}},
["LocalStorageService"]={1,"Instance",{}},
["LocalizationService"]={1,"Instance",{}},
["LodDataService"]={1,"Instance",{}},
["LogReporterService"]={1,"Instance",{}},
["LogService"]={1,"Instance",{}},
["LoginService"]={1,"Instance",{}},
["LuaSettings"]={1,"Instance",{}},
["LuaSourceContainer"]={0,"Instance",{{"ScriptGuid","01",1}}},
["LuaWebService"]={1,"Instance",{}},
["LuauExpressionService"]={1,"Instance",{}},
["LuauScriptAnalyzerService"]={1,"Instance",{}},
["MLModelDeliveryService"]={1,"Instance",{}},
["MLService"]={1,"Instance",{}},
["ManualGlue"]={0,"ManualSurfaceJointInstance",{}},
["ManualSurfaceJointInstance"]={0,"JointInstance",{}},
["ManualWeld"]={0,"ManualSurfaceJointInstance",{}},
["MarketplaceService"]={1,"Instance",{}},
["MatchmakingService"]={1,"Instance",{}},
["MaterialGenerationService"]={1,"Instance",{}},
["MaterialService"]={1,"Instance",{{"AsphaltName","01",1},{"BasaltName","01",1},{"BrickName","01",1},{"CardboardName","01",1},{"CarpetName","01",1},{"CeramicTilesName","01",1},{"ClayRoofTilesName","01",1},{"CobblestoneName","01",1},{"ConcreteName","01",1},{"CorrodedMetalName","01",1},{"CrackedLavaName","01",1},{"DiamondPlateName","01",1},{"FabricName","01",1},{"FoilName","01",1},{"GlacierName","01",1},{"GraniteName","01",1},{"GrassName","01",1},{"GroundName","01",1},{"IceName","01",1},{"LeafyGrassName","01",1},{"LeatherName","01",1},{"LimestoneName","01",1},{"MarbleName","01",1},{"MetalName","01",1},{"MudName","01",1},{"PavementName","01",1},{"PebbleName","01",1},{"PlasterName","01",1},{"PlasticName","01",1},{"RockName","01",1},{"RoofShinglesName","01",1},{"RubberName","01",1},{"SaltName","01",1},{"SandName","01",1},{"SandstoneName","01",1},{"SlateName","01",1},{"SmoothPlasticName","01",1},{"SnowName","01",1},{"Use2022MaterialsXml","02","Use2022Materials"},{"Use2022MaterialsXml","02",1},{"WoodName","01",1},{"WoodPlanksName","01",1}}},
["MemStorageService"]={1,"Instance",{}},
["MemoryStoreService"]={1,"Instance",{}},
["MeshContentProvider"]={1,"CacheableContentProvider",{}},
["MeshPart"]={0,"TriangleMeshPart",{{"DoubleSided","02"},{"HasJointOffset","02",1},{"HasSkinnedMesh","02",1},{"InitialSize","0e",1},{"JointOffset","0e",1},{"MeshContent","22"},{"PhysicsData","01",1},{"RenderFidelity","12"},{"TextureContent","22"},{"VertexCount","03",1}}},
["MessageBusService"]={1,"Instance",{}},
["MessagingService"]={1,"Instance",{}},
["MetaBreakpointManager"]={1,"Instance",{}},
["MicroProfilerService"]={1,"Instance",{{"ContextLabel","01"}}},
["Model"]={0,"PVInstance",{{"ExplorerIconContent","22"},{"LevelOfDetail","12"},{"ModelMeshCFrame","10",1},{"ModelMeshData","1c",1},{"ModelMeshSize","0e",1},{"ModelStreamingMode","12"},{"NeedsPivotMigration","02",1},{"PrimaryPart","13"},{"ScaleFactor","04","Scale",1},{"SlimHash","1c",1},{"SlimNormalizationData","1c",1},{"WorldPivotData","1e",1}}},
["ModelInfoService"]={1,"Instance",{}},
["ModerationService"]={1,"Instance",{}},
["ModuleScript"]={0,"LuaSourceContainer",{{"LinkedSource","01"},{"Source","01"}}},
["MomentsService"]={1,"Instance",{}},
["Motor"]={0,"JointInstance",{{"DesiredAngle","04"},{"MaxVelocity","04"}}},
["Motor6D"]={0,"Motor",{}},
["MouseService"]={1,"Instance",{}},
["NavigationService"]={1,"Instance",{}},
["NegateOperation"]={0,"PartOperation",{{"PreviousOperation","12",1}}},
["NetworkClient"]={1,"NetworkPeer",{}},
["NetworkPeer"]={0,"Instance",{}},
["NetworkServer"]={1,"NetworkPeer",{}},
["NetworkSettings"]={1,"Instance",{{"HttpProxyEnabled","02"},{"HttpProxyURL","01"},{"InboundNetworkJitterMs","04"},{"InboundNetworkLossPercent","04"},{"InboundNetworkMinDelayMs","04"},{"IncomingReplicationLag","05"},{"OutboundNetworkJitterMs","04"},{"OutboundNetworkLossPercent","04"},{"OutboundNetworkMinDelayMs","04"},{"PrintJoinSizeBreakdown","02"},{"PrintPhysicsErrors","02"},{"PrintStreamInstanceQuota","02"},{"RandomizeJoinInstanceOrder","02"},{"RenderStreamedRegions","02"},{"ShowActiveAnimationAsset","02"}}},
["NonReplicatedCSGDictionaryService"]={1,"FlyweightService",{}},
["NotificationService"]={1,"Instance",{}},
["NumberValue"]={0,"ValueBase",{{"Value","05"}}},
["Object"]={0,"",{}},
["ObjectValue"]={0,"ValueBase",{{"Value","13"}}},
["OmniRecommendationsService"]={1,"Instance",{}},
["OpenCloudService"]={1,"Instance",{}},
["PVInstance"]={0,"Instance",{}},
["PackageService"]={1,"Instance",{}},
["PackageUIService"]={1,"Instance",{}},
["Packages"]={1,"Instance",{{"IsDehydrated","02",1},{"OverridesRecalculated","02",1},{"ShellPackagesCount","03",1},{"SkippedInstancesCount","03",1}}},
["Part"]={0,"FormFactorPart",{{"shape","12","Shape"}}},
["PartOperation"]={0,"TriangleMeshPart",{{"ChildData","01",1},{"ChildData2","1c",1},{"ComponentIndex","03",1},{"Content","22",1},{"FormFactor","12",1},{"InitialSize","0e",1},{"MeshData","01",1},{"MeshData2","1c",1},{"OffCentered","02",1},{"PhysicsData","01",1},{"RenderFidelity","12"},{"SmoothingAngle","04"},{"SolidMeshHolder","1c",1},{"TriangleCount","03"},{"UsePartColor","02"}}},
["ParticleEmitter"]={0,"Instance",{{"Acceleration","0e"},{"AlphaErosion","15"},{"BaseWarpStrength","15"},{"Brightness","04"},{"Color","16"},{"DetailContent","22"},{"DetailEnabled","02"},{"DetailRotSpeed","17"},{"DetailRotation","17"},{"DetailScrollSpeedX","15"},{"DetailScrollSpeedY","15"},{"DetailSize","15"},{"DetailSquash","15"},{"DetailWarpStrength","15"},{"Drag","04"},{"EmissionDirection","12"},{"Enabled","02"},{"FlipbookBlendFrames","02"},{"FlipbookFramerate","17"},{"FlipbookIncompatible","01"},{"FlipbookLayout","12"},{"FlipbookMode","12"},{"FlipbookSizeX","03"},{"FlipbookSizeY","03"},{"FlipbookStartRandom","02"},{"Lifetime","17"},{"LightEmission","04"},{"LightInfluence","04"},{"LockedToPart","02"},{"Orientation","12"},{"Rate","04"},{"RotSpeed","17"},{"Rotation","17"},{"Shape","12"},{"ShapeInOut","12"},{"ShapePartial","04"},{"ShapeStyle","12"},{"Size","15"},{"Speed","17"},{"SpreadAngle","0d"},{"Squash","15"},{"TextureContent","22"},{"TimeScale","04"},{"Transparency","15"},{"VelocityInheritance","04"},{"WarpContent","22"},{"WarpEnabled","02"},{"WarpRotSpeed","17"},{"WarpRotation","17"},{"WarpScrollSpeedX","15"},{"WarpScrollSpeedY","15"},{"WarpSize","15"},{"WarpSquash","15"},{"WindAffectsDrag","02"},{"ZOffset","04"}}},
["PartyEmulatorService"]={1,"Instance",{}},
["PatchBundlerFileWatch"]={1,"Instance",{}},
["PathfindingService"]={1,"Instance",{}},
["PerformanceControlService"]={1,"Instance",{}},
["PermissionsService"]={1,"Instance",{}},
["PhysicsService"]={1,"Instance",{}},
["PhysicsSettings"]={1,"Instance",{{"AllowSleep","02"},{"AreAnchorsShown","02"},{"AreAssembliesShown","02"},{"AreAssemblyCentersOfMassShown","02"},{"AreAwakePartsHighlighted","02"},{"AreBodyTypesShown","02"},{"AreCollisionCostsShown","02"},{"AreConstraintForcesShownForSelectedOrHoveredInstances","02"},{"AreConstraintTorquesShownForSelectedOrHoveredInstances","02"},{"AreContactForcesShownForSelectedOrHoveredAssemblies","02"},{"AreContactIslandsShown","02"},{"AreContactPointsShown","02"},{"AreGravityForcesShownForSelectedOrHoveredAssemblies","02"},{"AreJointCoordinatesShown","02"},{"AreMagnitudesShownForDrawnForcesAndTorques","02"},{"AreMechanismsShown","02"},{"AreModelCoordsShown","02"},{"AreNonAnchorsShown","02"},{"AreOwnersShown","02"},{"ArePartCoordsShown","02"},{"AreRegionsShown","02"},{"AreSolverIslandsShown","02"},{"AreTerrainReplicationRegionsShown","02"},{"AreTimestepsShown","02"},{"AreUnalignedPartsShown","02"},{"AreWorldCoordsShown","02"},{"CollisionGeomColorByMemory","02"},{"CollisionGeomDrawOriginalParts","02"},{"CollisionGeomMatchPartTransparency","02"},{"CollisionGeomOverlayTransparency","04"},{"CollisionGeomShowCollidableParts","02"},{"CollisionGeomShowCollisionGroup","01"},{"CollisionGeomShowQueryableParts","02"},{"CollisionGeomShowTouchableParts","02"},{"DisableCSGv2","02"},{"DisableCSGv3ForPlugins","02"},{"DrawConstraintsNetForce","02"},{"DrawContactsNetForce","02"},{"DrawShapecast","02"},{"DrawTotalNetForce","02"},{"EnableForceVisualizationSmoothing","02"},{"FluidForceDrawScale","04"},{"ForceCSGv2","02",1},{"ForceDrawScale","04"},{"ForceVisualizationSmoothingSteps","03"},{"IsInterpolationThrottleShown","02"},{"IsReceiveAgeShown","02"},{"IsTreeShown","02"},{"PhysicsEnvironmentalThrottle","12"},{"ShowDecompositionGeometry","02"},{"ShowFluidForcesForSelectedOrHoveredMechanisms","02"},{"ShowInstanceNamesForDrawnForcesAndTorques","02"},{"SolverConvergenceMetricType","12"},{"SolverConvergenceVisualizationMode","12"},{"ThrottleAdjustTime","05"},{"TorqueDrawScale","04"},{"UseCSGv2","02"}}},
["PinShortcutService"]={1,"Instance",{}},
["PlaceAssetIdsService"]={1,"Instance",{}},
["PlaceSettings"]={1,"Instance",{}},
["PlaceStatsService"]={1,"Instance",{}},
["PlacesService"]={1,"Instance",{}},
["Plane"]={0,"PlaneConstraint",{}},
["PlaneConstraint"]={0,"Constraint",{}},
["Platform"]={0,"Part",{}},
["PlatformCloudStorageService"]={1,"Instance",{}},
["PlatformFriendsService"]={1,"Instance",{}},
["PlatformLibraries"]={1,"Instance",{}},
["PlayerDataService"]={1,"Instance",{}},
["PlayerEmulatorService"]={1,"Instance",{{"CustomPoliciesEnabled","02",1},{"EmulatedCountryCode","01",1},{"EmulatedGameLocale","01",1},{"PlayerEmulationEnabled","02",1},{"PrerollAdEnabled","02",1},{"PseudolocalizationEnabled","02",1},{"SerializedEmulatedPolicyInfo","01",1},{"TextElongationFactor","03",1}}},
["PlayerHydrationService"]={1,"Instance",{}},
["PlayerViewService"]={1,"Instance",{}},
["Players"]={1,"Instance",{{"BanningEnabled","02"},{"CharacterAutoLoads","02"},{"MaxPlayersInternal","03","MaxPlayers"},{"PreferredPlayersInternal","03","PreferredPlayers"},{"RespawnTime","04"},{"UseStrafingAnimations","02"}}},
["PluginConnectionService"]={1,"Instance",{}},
["PluginDebugService"]={1,"Instance",{}},
["PluginGui"]={0,"LayerCollector",{{"Title","01"}}},
["PluginGuiService"]={1,"Instance",{}},
["PluginManagementService"]={1,"Instance",{}},
["PluginPolicyService"]={1,"Instance",{}},
["PluginService"]={1,"Instance",{}},
["PointLight"]={0,"Light",{{"Range","04"}}},
["PointsService"]={1,"Instance",{}},
["PolicyService"]={1,"Instance",{{"IsLuobuServer","12",1},{"LuobuWhitelisted","12",1}}},
["PopLatencyService"]={1,"Instance",{}},
["PostEffect"]={0,"Instance",{{"Enabled","02"}}},
["Preloaded"]={1,"Instance",{}},
["PrismaticConstraint"]={0,"SlidingBallConstraint",{}},
["ProceduralBehaviorSchedulerService"]={1,"Instance",{}},
["ProcessInstancePhysicsService"]={1,"Instance",{}},
["ProjectService"]={1,"Instance",{{"ContentMap","1c",1}}},
["ProximityPromptService"]={1,"Instance",{{"Enabled","02"},{"MaxIndicatorsVisible","03"},{"MaxPromptsVisible","03"}}},
["PublishService"]={1,"Instance",{}},
["QWidgetPluginGui"]={0,"PluginGui",{}},
["QueueService"]={1,"Instance",{}},
["RayValue"]={0,"ValueBase",{{"Value","08"}}},
["RbxAnalyticsService"]={1,"Instance",{}},
["RecommendationService"]={1,"Instance",{}},
["ReflectionService"]={1,"Instance",{}},
["RelativeGui"]={0,"GuiObject",{}},
["RemoteCommandService"]={1,"Instance",{}},
["RemoteCursorService"]={1,"Instance",{}},
["RemoteDebuggerServer"]={1,"Instance",{}},
["RenderSettings"]={1,"Instance",{{"AutoFRMLevel","03"},{"EagerBulkExecution","02"},{"EditQualityLevel","12"},{"Enable VR Mode","02"},{"ExportMergeByMaterial","02"},{"FrameRateManager","12"},{"GraphicsMode","12"},{"MeshCacheSize","03"},{"MeshPartDetailLevel","12"},{"QualityLevel","12"},{"ReloadAssets","02"},{"RenderCSGTrianglesDebug","02"},{"ShowBoundingBoxes","02"},{"ViewMode","12"}}},
["ReplicatedFirst"]={1,"Instance",{}},
["ReplicatedStorage"]={1,"Instance",{}},
["RequestOrchestratorService"]={1,"Instance",{}},
["RibbonNotificationService"]={1,"Instance",{}},
["RigidConstraint"]={0,"Constraint",{}},
["RobloxPluginGuiService"]={1,"Instance",{}},
["RobloxReplicatedStorage"]={1,"Instance",{}},
["RobloxServerStorage"]={1,"Instance",{}},
["RodConstraint"]={0,"Constraint",{{"Length","04"},{"LimitAngle0","04"},{"LimitAngle1","04"},{"LimitsEnabled","02"},{"Thickness","04"}}},
["RolloutValidationService"]={1,"Instance",{}},
["RomarkRbxAnalyticsService"]={1,"Instance",{}},
["RomarkService"]={1,"Instance",{}},
["RopeConstraint"]={0,"Constraint",{{"Length","04"},{"Restitution","04"},{"Thickness","04"},{"WinchEnabled","02"},{"WinchForce","04"},{"WinchResponsiveness","04"},{"WinchSpeed","04"},{"WinchTarget","04"}}},
["Rotate"]={0,"JointInstance",{}},
["RotateP"]={0,"DynamicRotate",{}},
["RotateV"]={0,"DynamicRotate",{}},
["RtMessagingService"]={1,"Instance",{}},
["RunService"]={1,"Instance",{}},
["RuntimeContentService"]={1,"Instance",{}},
["RuntimeScriptService"]={1,"Instance",{}},
["SafetyService"]={1,"Instance",{{"IsCaptureModeForReport","02"}}},
["SceneAnalysisService"]={1,"Instance",{}},
["ScreenGui"]={0,"LayerCollector",{{"ClipToDeviceSafeArea","02"},{"DisplayOrder","03"},{"SafeAreaCompatibility","12"},{"ScreenInsets","12"}}},
["Script"]={0,"BaseScript",{{"Source","01"}}},
["ScriptChangeService"]={1,"Instance",{}},
["ScriptCloneWatcher"]={1,"Instance",{}},
["ScriptCloneWatcherHelper"]={1,"Instance",{}},
["ScriptCommitService"]={1,"Instance",{}},
["ScriptContext"]={1,"Instance",{}},
["ScriptDebuggerService"]={1,"Instance",{}},
["ScriptDiagnosticsService"]={1,"Instance",{}},
["ScriptEditorService"]={1,"Instance",{}},
["ScriptProfilerService"]={1,"Instance",{}},
["ScriptRegistrationService"]={1,"Instance",{}},
["ScriptScannerService"]={1,"Instance",{}},
["ScriptService"]={1,"Instance",{}},
["ScrollingFrame"]={0,"GuiObject",{{"AutomaticCanvasSize","12"},{"BottomImageContent","22"},{"CanvasPosition","0d"},{"CanvasSize","07"},{"ElasticBehavior","12"},{"HorizontalScrollBarInset","12"},{"MidImageContent","22"},{"ScrollBarImageColor3","0c"},{"ScrollBarImageTransparency","04"},{"ScrollBarThickness","03"},{"ScrollingDirection","12"},{"ScrollingEnabled","02"},{"TopImageContent","22"},{"VerticalScrollBarInset","12"},{"VerticalScrollBarPosition","12"}}},
["Seat"]={0,"Part",{{"Disabled","02"}}},
["Selection"]={1,"Instance",{}},
["SelectionHighlightManager"]={1,"Instance",{}},
["SerializationService"]={1,"Instance",{}},
["ServerScriptService"]={1,"Instance",{{"LoadStringEnabled","02",1}}},
["ServerStorage"]={1,"Instance",{}},
["ServiceProvider"]={0,"Instance",{}},
["ServiceVisibilityService"]={1,"Instance",{{"HiddenServices","01"},{"VisibleServices","01"}}},
["SessionCheckService"]={1,"Instance",{}},
["SessionService"]={1,"Instance",{}},
["SessionStorage"]={1,"Instance",{}},
["SharedTableRegistry"]={1,"Instance",{}},
["SkateboardPlatform"]={0,"Part",{{"Steer","03"},{"StickyWheels","02"},{"Throttle","03"}}},
["Sky"]={0,"Instance",{{"CelestialBodiesShown","02"},{"MoonAngularSize","04"},{"MoonTextureContent","22"},{"SkyboxBackContent","22"},{"SkyboxDownContent","22"},{"SkyboxFrontContent","22"},{"SkyboxLeftContent","22"},{"SkyboxOrientation","0e"},{"SkyboxRightContent","22"},{"SkyboxUpContent","22"},{"StarCount","03"},{"SunAngularSize","04"},{"SunTextureContent","22"}}},
["SlidingBallConstraint"]={0,"Constraint",{{"ActuatorType","12"},{"LimitsEnabled","02"},{"LinearResponsiveness","04"},{"LowerLimit","04"},{"MotorMaxAcceleration","04"},{"MotorMaxForce","04"},{"Restitution","04"},{"ServoMaxForce","04"},{"Size","04"},{"SoftlockServoUponReachingTarget","02"},{"Speed","04"},{"TargetPosition","04"},{"UpperLimit","04"},{"Velocity","04"}}},
["SlimAnimationReplicationService"]={1,"Instance",{}},
["SlimContentProvider"]={1,"CacheableContentProvider",{}},
["SlimDebugSettings"]={1,"Instance",{}},
["SlimReplicationService"]={1,"Instance",{}},
["SlimService"]={1,"Instance",{}},
["Smoke"]={0,"Instance",{{"Color","0c"},{"Enabled","02"},{"opacity_xml","04","Opacity"},{"riseVelocity_xml","04","RiseVelocity"},{"size_xml","04","Size"},{"TimeScale","04"}}},
["SmoothVoxelsUpgraderService"]={1,"Instance",{}},
["Snap"]={0,"JointInstance",{}},
["SocialService"]={1,"Instance",{}},
["SolidModelContentProvider"]={1,"CacheableContentProvider",{}},
["Sound"]={0,"Instance",{{"AcousticSimulationEnabled","02"},{"AudioContent","22"},{"LoopRegion","17"},{"Looped","02"},{"xmlRead_MaxDistance_3","04","MaxDistance"},{"PlayOnRemove","02"},{"PlaybackRegion","17"},{"PlaybackRegionsEnabled","02"},{"PlaybackSpeed","04"},{"Playing","02"},{"xmlRead_MaxDistance_3","04","RollOffMaxDistance"},{"EmitterSize","04","RollOffMinDistance"},{"RollOffMode","12"},{"SoundGroup","13"},{"TimePosition","05"},{"Volume","04"}}},
["SoundService"]={1,"Instance",{{"AcousticSimulationEnabled","02"},{"AmbientReverb","12"},{"AudioApiByDefault","12",1},{"CharacterSoundsUseNewApi","12"},{"DefaultListenerLocation","12"},{"DiffractionEnabled","02"},{"DistanceFactor","04"},{"DopplerScale","04"},{"IsNewExpForAudioApiByDefault","02",1},{"ListenerCFrame","10"},{"ListenerObject","13"},{"ListenerType","12"},{"OcclusionEnabled","02"},{"RespectFilteringEnabled","02"},{"ReverbEnabled","02"},{"RolloffScale","04"},{"VolumetricAudio","12",1}}},
["SoundShimService"]={1,"Instance",{}},
["Sparkles"]={0,"Instance",{{"Enabled","02"},{"SparkleColor","0c"},{"TimeScale","04"}}},
["SpawnLocation"]={0,"Part",{{"AllowTeamChangeOnTouch","02"},{"Duration","03"},{"Enabled","02"},{"Neutral","02"},{"TeamColor","0b"}}},
["SpawnerService"]={1,"Instance",{}},
["SpotLight"]={0,"Light",{{"Angle","04"},{"Face","12"},{"Range","04"}}},
["SpringConstraint"]={0,"Constraint",{{"Coils","04"},{"Damping","04"},{"FreeLength","04"},{"LimitsEnabled","02"},{"MaxForce","04"},{"MaxLength","04"},{"MinLength","04"},{"Radius","04"},{"Stiffness","04"},{"Thickness","04"}}},
["StartPageService"]={1,"Instance",{}},
["StarterGui"]={1,"BasePlayerGui",{{"ClipsDescendantsSupportsRotation","12",1},{"InteractionMode","12"},{"ResetPlayerGuiOnSpawn","02"},{"RtlTextSupport","12",1},{"ScreenOrientation","12"},{"ShowDevelopmentGui","02"},{"StudioDefaultStyleSheet","13",1},{"StudioInsertWidgetLayerCollectorAutoLinkStyleSheet","13",1},{"VirtualCursorMode","12"}}},
["StarterPack"]={1,"Instance",{}},
["StarterPlayer"]={1,"Instance",{{"AllowCustomAnimations","02",1},{"AutoJumpEnabled","02"},{"AvatarJointUpgrade_SerializedRollout","12","AvatarJointUpgrade"},{"CameraMaxZoomDistance","04"},{"CameraMinZoomDistance","04"},{"CameraMode","12"},{"CharacterBreakJointsOnDeath","02"},{"CharacterJumpHeight","04"},{"CharacterJumpPower","04"},{"CharacterMaxSlopeAngle","04"},{"CharacterUseJumpPower","02"},{"CharacterWalkSpeed","04"},{"ClassicDeath","02"},{"CreateDefaultPlayerModule","02"},{"DevCameraOcclusionMode","12"},{"DevComputerCameraMovementMode","12"},{"DevComputerMovementMode","12"},{"DevTouchCameraMovementMode","12"},{"DevTouchMovementMode","12"},{"EnableDynamicHeads","12",1},{"EnableMouseLockOption","02"},{"GameSettingsAvatar","12",1},{"GameSettingsR15Collision","12",1},{"HealthDisplayDistance","04"},{"LoadCharacterAppearance","02"},{"LoadCharacterLayeredClothing","12",1},{"LuaCharacterController","12"},{"NameDisplayDistance","04"},{"PlaceAvatarRules","13"},{"PlayerModuleStatus","03",1},{"UseImprovedCharacterEvents","12",1},{"UserEmotesEnabled","02"}}},
["StartupMessageService"]={1,"Instance",{}},
["Stats"]={1,"Instance",{}},
["StopWatchReporter"]={1,"Instance",{}},
["StringValue"]={0,"ValueBase",{{"Value","01"}}},
["Studio"]={1,"Instance",{{"ActionOnAutoResumeSync","12"},{"ActionOnStopSync","12"},{"Active Color","0c"},{"Active Hover Over Color","0c"},{"Allow Local Plugins To Create Assets","02"},{"Always Save Script Changes","02"},{"Animate Hover Over","02"},{"Animation Skeleton Scale","04"},{"Animation Skeleton Transparency","04"},{"Auto Clean Empty Line","02"},{"Auto Closing Brackets","02"},{"Auto Closing Quotes","02"},{"Auto Delete Closing Brackets and Quotes","02"},{"Auto Indent Rule","12"},{"Auto-Recovery Enabled","02"},{"Auto-Recovery Interval (Minutes)","03"},{"AutoPlayAnimatedImages","02",1},{"AutoResumeSyncOnPlaceOpen","02"},{"AutoUpdateEnabled","02"},{"AutocompleteAcceptanceBehavior","12"},{"Automatically trigger AI Code Completion","02"},{"Basic Objects Display Mode","12"},{"Camera Mouse Wheel Speed","04"},{"Camera Orbit Speed","04"},{"Camera Pan Speed","04"},{"Camera Shift Speed","04"},{"Camera Speed","04"},{"Camera Speed Adjust Binding","12"},{"Camera Zoom to Mouse Position","02"},{"CameraAltLeftMouseToRotate","02"},{"CameraFocusFillPercent","04"},{"CameraKeyMoveSmoothing","02"},{"CameraLogarithmicZoom","02"},{"CameraMouseMultiplier","04"},{"CameraNavigationModel","12"},{"CameraNavigationModelLocked","02"},{"CameraRotateCursorLock","12"},{"CameraRotateShiftFactor","04"},{"CameraShiftFactor","04"},{"CameraTweenFocus","02"},{"CameraZoomStep","04"},{"CameraZoomToMousePosition","02"},{"Clear Output On Start","02"},{"CommandBarEnterExec","02"},{"CommandBarHistoryLen","03"},{"CommandBarLocalState","02"},{"DefaultScriptSyncFileType","12"},{"DeprecatedObjectsShown","02"},{"DisplayLanguage","01"},{"DraggerActiveColor","0c"},{"DraggerLengthFactor","04"},{"DraggerMajorGridIncrement","03"},{"DraggerMaxSoftSnaps","03"},{"DraggerPassiveColor","0c"},{"DraggerScaleFactor","04"},{"DraggerShowAxisTicks","02"},{"DraggerShowDraggedPoint","02"},{"DraggerShowHoverRuler","02"},{"DraggerShowMeasurement","02"},{"DraggerShowNegativeAxes","02"},{"DraggerShowPlanes","02"},{"DraggerShowTargetSnap","02"},{"DraggerShowTrackball","02"},{"DraggerShowWhileDragging","02"},{"DraggerSoftSnapMarginFactor","04"},{"DraggerSummonMarginFactor","04"},{"DraggerTiltRotateDuration","04"},{"Enable Autocomplete","02"},{"Enable Autocomplete Doc View","02"},{"Enable Client/Server MDI","02"},{"Enable CoreScript Debugger","02"},{"Enable Flag Editor","02"},{"Enable Http Sandboxing","02"},{"Enable Internal Beta Features","02"},{"Enable Internal Features","02"},{"Enable Script Analysis","02"},{"Enable Scrollbar Markers","02"},{"Enable Signature Help","02"},{"Enable Signature Help Doc View","02"},{"Enable Temporary Tabs","02"},{"Enable Temporary Tabs In Explorer","02"},{"Enable Type Hover","02"},{"EnableCodeAssist","02"},{"EnableFindOnType","02"},{"EnableIndentationRulers","02"},{"EnableOnTypeAutocomplete","02",1},{"EnableOvertypeMode","02"},{"EnableSelectionTooltips","02"},{"EnableStudioStreaming","02"},{"ExternalEditorMode","12"},{"Format On Paste","02"},{"Format On Type","02"},{"Highlight Current Line","02"},{"Highlight Occurances","02"},{"Hover Animate Speed","12"},{"Hover Box Thickness","04"},{"Hover Line Thickness","03"},{"Hover Over Color","0c"},{"Indent Using Spaces","02"},{"LargeFileLineCountThreshold","03"},{"LargeFileThreshold","03"},{"Line Thickness","04"},{"LoadAllBuiltinPluginsInRunModes","02"},{"LoadInternalPlugins","02"},{"LoadUserPluginsInRunModes","02"},{"LuaDebuggerEnabled","02"},{"Main Volume","04"},{"MaxFindReplaceAllResults","03"},{"Maximum Output Lines","03"},{"Only Play Audio from Window in Focus","02"},{"Output Layout Mode","12"},{"PermissionLevelShown","12"},{"Physical Draggers Select Scope By Default","02"},{"Pivot Snap To Geometry Color","0c"},{"PluginDebuggingEnabled","02"},{"PreferredTextSize","12"},{"ReloadBuiltinPluginsOnChange","02"},{"ReloadLocalPluginsOnChange","02"},{"Respect Studio shortcuts when game has focus","02"},{"Rulers","01"},{"RuntimeUndoBehavior","12"},{"Script Editor Color Preset","12"},{"ScriptEditorShouldShowPluginMethods","02",1},{"ScriptTimeoutLength","03"},{"Scroll Past Last Line","02"},{"Select Color","0c"},{"Select/Hover Color","0c"},{"Selection Box Thickness","04"},{"Selection Line Thickness","03"},{"Set Pivot of Imported Parts","02"},{"Show Animation Skeleton","02"},{"Show Animation Skeleton Attachments","02"},{"Show Animation Skeleton Axes","02"},{"Show Animation Skeleton Rotations","02"},{"Show Animation Skeleton Text","02"},{"Show Core GUI in Explorer while Playing","02"},{"Show Diagnostics Bar","02"},{"Show FileSyncService","02"},{"Show Hidden Objects in Explorer","02"},{"Show Hover Over","02"},{"Show Light Guides","02"},{"Show Navigation Labels","02"},{"Show Navigation Mesh","02"},{"Show Pathfinding Links","02"},{"Show Plugin GUI Service in Explorer","02"},{"Show Singly Selected Attachment Parent Frame","02"},{"Show Whitespace","02"},{"Show plus button on hover in Explorer","02"},{"ShowCorePackagesInExplorer","02"},{"Skip Closing Brackets and Quotes","02"},{"Tab Width","03"},{"Text Wrapping","02"},{"Use Bounding Box Move Handles","02"},{"UseDefaultExternalEditor","02"},{"VAxisColor","0c"},{"XAxisColor","0c"},{"YAxisColor","0c"},{"ZAxisColor","0c"}}},
["StudioAssetService"]={1,"Instance",{}},
["StudioCameraService"]={1,"Instance",{{"FocusDistance","04"},{"GraspDistance","04"},{"LoggingEnabled","02"}}},
["StudioCaptureService"]={1,"Instance",{}},
["StudioData"]={1,"Instance",{{"EnableScriptCollabByDefaultOnLoad","02",1}}},
["StudioDeviceEmulatorService"]={1,"Instance",{}},
["StudioDeviceSimulatorService"]={1,"Instance",{}},
["StudioPublishService"]={1,"Instance",{{"PublishLocked","02"}}},
["StudioScriptDebugEventListener"]={1,"Instance",{}},
["StudioSdkService"]={1,"Instance",{}},
["StudioService"]={1,"Instance",{{"Secrets","01"}}},
["StudioTestService"]={1,"Instance",{{"EditModeActive","02"}}},
["StudioUserService"]={1,"Instance",{}},
["StudioWidgetsService"]={1,"Instance",{}},
["StylingService"]={1,"Instance",{}},
["SunRaysEffect"]={0,"PostEffect",{{"Intensity","04"},{"Spread","04"}}},
["SurfaceGui"]={0,"SurfaceGuiBase",{{"AlwaysOnTop","02"},{"Brightness","04"},{"CanvasSize","0d"},{"ClipsDescendants","02"},{"LightInfluence","04"},{"MaxDistance","04"},{"PixelsPerStud","04"},{"SizingMode","12"},{"ToolPunchThroughDistance","04"},{"ZOffset","04"}}},
["SurfaceGuiBase"]={0,"LayerCollector",{{"Active","02"},{"Adornee","13"},{"Face","12"}}},
["SurfaceLight"]={0,"Light",{{"Angle","04"},{"Face","12"},{"Range","04"}}},
["SystemThemeService"]={1,"Instance",{}},
["TaskScheduler"]={1,"Instance",{{"ThreadPoolConfig","12"}}},
["Team"]={0,"Instance",{{"AutoAssignable","02"},{"TeamColor","0b"}}},
["TeamCreateData"]={1,"Instance",{}},
["TeamCreatePublishService"]={1,"Instance",{}},
["TeamCreateService"]={1,"Instance",{}},
["Teams"]={1,"Instance",{}},
["TelemetryService"]={1,"Instance",{}},
["TeleportService"]={1,"Instance",{}},
["TemporaryCageMeshProvider"]={1,"Instance",{}},
["TemporaryScriptService"]={1,"Instance",{}},
["Terrain"]={0,"BasePart",{{"AcquisitionMethod","12",1},{"Decoration","02"},{"GrassLength","04"},{"Materials","1c",1},{"PhysicsGrid","01",1},{"SmoothGrid","01",1},{"SmoothVoxelsUpgraded","02",1},{"WaterColor","0c"},{"WaterReflectance","04"},{"WaterTransparency","04"},{"WaterWaveSize","04"},{"WaterWaveSpeed","04"}}},
["TestCoordinatorService"]={1,"Instance",{}},
["TestService"]={1,"Instance",{{"AutoRuns","02"},{"Description","01"},{"ExecuteWithStudioRun","02"},{"IsPhysicsEnvironmentalThrottled","02"},{"IsSleepAllowed","02"},{"NumberOfPlayers","03"},{"SimulateSecondsLag","05"},{"ThrottlePhysicsToRealtime","02"},{"Timeout","05"}}},
["TextBox"]={0,"GuiObject",{{"ClearTextOnFocus","02"},{"FontFace","20"},{"LineHeight","04"},{"LocalizationMatchIdentifier","01",1},{"LocalizationMatchedSourceText","01",1},{"MaxVisibleGraphemes","03"},{"MultiLine","02"},{"OpenTypeFeatures","01"},{"PlaceholderColor3","0c"},{"PlaceholderText","01"},{"RichText","02"},{"ShowNativeInput","02"},{"Text","01"},{"TextColor3","0c"},{"TextDirection","12"},{"TextEditable","02"},{"TextScaled","02"},{"TextSize","04"},{"TextStrokeColor3","0c"},{"TextStrokeTransparency","04"},{"TextTransparency","04"},{"TextTruncate","12"},{"TextWrapped","02"},{"TextXAlignment","12"},{"TextYAlignment","12"}}},
["TextBoxService"]={1,"Instance",{}},
["TextButton"]={0,"GuiButton",{{"FontFace","20"},{"LineHeight","04"},{"LocalizationMatchIdentifier","01",1},{"LocalizationMatchedSourceText","01",1},{"MaxVisibleGraphemes","03"},{"OpenTypeFeatures","01"},{"RichText","02"},{"Text","01"},{"TextColor3","0c"},{"TextDirection","12"},{"TextScaled","02"},{"TextSize","04"},{"TextStrokeColor3","0c"},{"TextStrokeTransparency","04"},{"TextTransparency","04"},{"TextTruncate","12"},{"TextWrapped","02"},{"TextXAlignment","12"},{"TextYAlignment","12"}}},
["TextChannelWindow"]={0,"GuiObject",{{"FontFace","20"},{"ShowAvatars","02"},{"Target","13"},{"UseDefaultFont","02"}}},
["TextChatService"]={1,"Instance",{{"ChatTranslationFTUXShown","02",1},{"ChatTranslationToggleEnabled","02",1},{"ChatVersion","12"},{"CreateDefaultCommands","02"},{"CreateDefaultTextChannels","02"},{"HasSeenDeprecationDialog","02",1},{"IsLegacyChatDisabled","02",1},{"PlatformIntegratedChat","12"}}},
["TextLabel"]={0,"GuiLabel",{{"FontFace","20"},{"LineHeight","04"},{"LocalizationMatchIdentifier","01",1},{"LocalizationMatchedSourceText","01",1},{"MaxVisibleGraphemes","03"},{"OpenTypeFeatures","01"},{"RichText","02"},{"Text","01"},{"TextColor3","0c"},{"TextDirection","12"},{"TextScaled","02"},{"TextSize","04"},{"TextStrokeColor3","0c"},{"TextStrokeTransparency","04"},{"TextTransparency","04"},{"TextTruncate","12"},{"TextWrapped","02"},{"TextXAlignment","12"},{"TextYAlignment","12"}}},
["TextService"]={1,"Instance",{}},
["Texture"]={0,"Decal",{{"OffsetStudsU","04"},{"OffsetStudsV","04"},{"StudsPerTileU","04"},{"StudsPerTileV","04"}}},
["TextureGenerationService"]={1,"Instance",{}},
["ThirdPartyUserService"]={1,"Instance",{}},
["TimerService"]={1,"Instance",{}},
["ToastNotificationService"]={1,"Instance",{}},
["Torque"]={0,"Constraint",{{"RelativeTo","12"},{"Torque","0e"}}},
["TorsionSpringConstraint"]={0,"Constraint",{{"Coils","04"},{"Damping","04"},{"LimitEnabled","02",1},{"LimitsEnabled","02"},{"MaxAngle","04"},{"MaxTorque","04"},{"Radius","04"},{"Restitution","04"},{"Stiffness","04"}}},
["TouchInputService"]={1,"Instance",{}},
["TraceRouteService"]={1,"Instance",{}},
["TracerService"]={1,"Instance",{}},
["Trail"]={0,"Instance",{{"Attachment0","13"},{"Attachment1","13"},{"Brightness","04"},{"Color","16"},{"Enabled","02"},{"FaceCamera","02"},{"Lifetime","04"},{"LightEmission","04"},{"LightInfluence","04"},{"MaxLength","04"},{"MinLength","04"},{"TextureContent","22"},{"TextureLength","04"},{"TextureMode","12"},{"Transparency","15"},{"WidthScale","15"}}},
["TriangleMeshPart"]={0,"BasePart",{{"AeroMeshData","1c",1},{"FluidFidelityInternal","12",1},{"InertiaMigrated","02",1},{"PhysicalConfigData","1c",1},{"UnscaledCofm","0e",1},{"UnscaledVolInertiaDiags","0e",1},{"UnscaledVolInertiaOffDiags","0e",1},{"UnscaledVolume","04",1}}},
["TrussPart"]={0,"BasePart",{{"style","12",1}}},
["TutorialService"]={1,"Instance",{}},
["TweenService"]={1,"Instance",{}},
["UGCAvatarService"]={1,"Instance",{}},
["UGCValidationService"]={1,"Instance",{}},
["UIAspectRatioConstraint"]={0,"UIConstraint",{{"AspectRatio","04"},{"AspectType","12"},{"DominantAxis","12"}}},
["UIBase"]={0,"Instance",{}},
["UIBlur"]={0,"UIComponent",{{"Color","0c"},{"Enabled","02"},{"Strength","12"},{"Transparency","04"}}},
["UIComponent"]={0,"UIBase",{}},
["UIConstraint"]={0,"UIComponent",{}},
["UICorner"]={0,"UIComponent",{{"BottomLeftRadius","06"},{"BottomRightRadius","06"},{"TopLeftRadius","06"},{"TopRightRadius","06"}}},
["UIDragDetector"]={0,"UIComponent",{{"ActivatedCursorIconContent","22"},{"BoundingBehavior","12"},{"BoundingUI","13"},{"CursorIconContent","22"},{"DragAxis","0d"},{"DragRelativity","12"},{"DragRotation","04"},{"DragSpace","12"},{"DragStyle","12"},{"DragUDim2","07"},{"Enabled","02"},{"MaxDragAngle","04"},{"MaxDragTranslation","07"},{"MinDragAngle","04"},{"MinDragTranslation","07"},{"ReferenceUIInstance","13"},{"ResponseStyle","12"},{"Selectable","02"},{"SelectionModeDragSpeed","07"},{"SelectionModeRotateSpeed","04"},{"UIDragSpeedAxisMapping","12"}}},
["UIDragDetectorService"]={1,"Instance",{}},
["UIFlexItem"]={0,"UIComponent",{{"FlexMode","12"},{"GrowRatio","04"},{"ItemLineAlignment","12"},{"ShrinkRatio","04"}}},
["UIGradient"]={0,"UIComponent",{{"Color","16"},{"Enabled","02"},{"Offset","0d"},{"Rotation","04"},{"Scale","04"},{"TileMode","12"},{"Transparency","15"},{"Type","12"}}},
["UIGridLayout"]={0,"UIGridStyleLayout",{{"CellPadding","07"},{"CellSize","07"},{"FillDirectionMaxCells","03"},{"StartCorner","12"}}},
["UIGridStyleLayout"]={0,"UILayout",{{"FillDirection","12"},{"HorizontalAlignment","12"},{"SortOrder","12"},{"VerticalAlignment","12"}}},
["UILayout"]={0,"UIComponent",{}},
["UIListLayout"]={0,"UIGridStyleLayout",{{"HorizontalFlex","12"},{"ItemLineAlignment","12"},{"Padding","06"},{"VerticalFlex","12"},{"Wraps","02"}}},
["UIPadding"]={0,"UIComponent",{{"PaddingBottom","06"},{"PaddingLeft","06"},{"PaddingRight","06"},{"PaddingTop","06"}}},
["UIPageLayout"]={0,"UIGridStyleLayout",{{"Animated","02"},{"Circular","02"},{"EasingDirection","12"},{"EasingStyle","12"},{"GamepadInputEnabled","02"},{"Padding","06"},{"ScrollWheelInputEnabled","02"},{"TouchInputEnabled","02"},{"TweenTime","04"}}},
["UIScale"]={0,"UIComponent",{{"Scale","04"}}},
["UIShadow"]={0,"UIComponent",{{"BlurRadius","06"},{"Color","0c"},{"Enabled","02"},{"Inset","02"},{"Mode","12"},{"Offset","07"},{"ShowBehindParent","02"},{"Spread","07"},{"Transparency","04"},{"ZIndex","03"}}},
["UISizeConstraint"]={0,"UIConstraint",{{"MaxSize","0d"},{"MinSize","0d"}}},
["UIStroke"]={0,"UIComponent",{{"ApplyStrokeMode","12"},{"BorderOffset","06"},{"BorderStrokePosition","12"},{"Color","0c"},{"Enabled","02"},{"LineJoinMode","12"},{"StrokeSizingMode","12"},{"Thickness","04"},{"Transparency","04"},{"ZIndex","03"}}},
["UITableLayout"]={0,"UIGridStyleLayout",{{"FillEmptySpaceColumns","02"},{"FillEmptySpaceRows","02"},{"MajorAxis","12"},{"Padding","07"}}},
["UITextSizeConstraint"]={0,"UIConstraint",{{"MaxTextSize","03"},{"MinTextSize","03"}}},
["UnionOperation"]={0,"PartOperation",{}},
["UniqueIdLookupService"]={1,"Instance",{}},
["UniversalConstraint"]={0,"Constraint",{{"LimitsEnabled","02"},{"MaxAngle","04"},{"Radius","04"},{"Restitution","04"}}},
["UnvalidatedAssetService"]={1,"Instance",{{"CachedData","01",1}}},
["UserGameSettings"]={1,"Instance",{{"AllTutorialsDisabled","02"},{"BadgeVisible","02"},{"CameraMode","12"},{"CameraYInverted","02",1},{"ChatTranslationEnabled","02",1},{"ChatTranslationFTUXShown","02",1},{"ChatTranslationLocale","01",1},{"ChatTranslationToggleEnabled","02",1},{"ChatVisible","02"},{"CompletedTutorials","01",1},{"ComputerCameraMovementChanged","02",1},{"ComputerCameraMovementMode","12"},{"ComputerMovementChanged","02",1},{"ComputerMovementMode","12"},{"ControlMode","12"},{"DefaultCameraID","01",1},{"FramerateCap","03",1},{"Fullscreen","02"},{"GamepadCameraSensitivity","04"},{"GraphicsOptimizationMode","12"},{"GraphicsQualityLevel","03"},{"HapticStrength","04",1},{"HasEverUsedVR","02"},{"MasterVolume","04"},{"MasterVolumeStudio","04"},{"MaxQualityEnabled","02"},{"MicroProfilerWebServerEnabled","02",1},{"MouseSensitivity","04"},{"MouseSensitivityFirstPerson","0d",1},{"MouseSensitivityThirdPerson","0d",1},{"OnScreenProfilerEnabled","02",1},{"PartyVoiceVolume","04"},{"PeoplePageLayout","12"},{"PerformanceStatsVisible","02",1},{"PlayerHeight","04",1},{"PlayerListVisible","02"},{"PlayerNamesEnabled","02"},{"PreferredTextSize","12",1},{"PreferredTransparency","04",1},{"QualityResetLevel","03",1},{"RCCProfilerRecordFrameRate","03"},{"RCCProfilerRecordTimeFrame","03"},{"ReadAloud","02",1},{"ReducedMotion","02",1},{"SavedQualityLevel","12"},{"StartMaximized","02",1},{"StartScreenPosition","0d",1},{"StartScreenSize","0d",1},{"TouchCameraMovementChanged","02",1},{"TouchCameraMovementMode","12"},{"TouchMovementChanged","02",1},{"TouchMovementMode","12"},{"UIScaleMultiplierHundredths","03",1},{"UiNavigationKeyBindEnabled","02",1},{"UsedCoreGuiIsVisibleToggle","02"},{"UsedCustomGuiIsVisibleToggle","02"},{"UsedHideHudShortcut","02"},{"VRComfortSetting","12",1},{"VREnabled","02"},{"VRRotationIntensity","03"},{"VRSafetyBubbleMode","12",1},{"VRSmoothRotationEnabled","02"},{"VRSmoothRotationEnabledCustomOption","02",1},{"VRThirdPersonFollowCamEnabled","02",1},{"VRThirdPersonFollowCamEnabledCustomOption","02",1},{"VignetteEnabled","02"},{"VignetteEnabledCustomOption","02",1},{"VoiceChatVolume","04"},{"gaID","01",1}}},
["UserInputService"]={1,"Instance",{{"LegacyInputEventsEnabled","02",1},{"MouseBehavior","12"},{"MouseIconContent","22"},{"MouseIconEnabled","02"}}},
["UserService"]={1,"Instance",{}},
["UserStorageService"]={1,"LocalStorageService",{}},
["VRService"]={1,"Instance",{{"AutomaticScaling","12"},{"AvatarGestures","02"},{"ControllerModels","12"},{"FadeOutViewOnCollision","02"},{"LaserPointer","12"}}},
["VRStatusService"]={1,"Instance",{}},
["ValueBase"]={0,"Instance",{}},
["Vector3Value"]={0,"ValueBase",{{"Value","0e"}}},
["VectorForce"]={0,"Constraint",{{"ApplyAtCenterOfMass","02"},{"Force","0e"},{"RelativeTo","12"}}},
["VehicleSeat"]={0,"BasePart",{{"Disabled","02"},{"HeadsUpDisplay","02"},{"MaxSpeed","04"},{"Steer","03"},{"SteerFloat","04"},{"Throttle","03"},{"ThrottleFloat","04"},{"Torque","04"},{"TurnSpeed","04"}}},
["VelocityMotor"]={0,"JointInstance",{{"CurrentAngle","04"},{"DesiredAngle","04"},{"Hole","13"},{"MaxVelocity","04"}}},
["VersionControlService"]={1,"Instance",{}},
["VideoCaptureService"]={1,"Instance",{}},
["VideoDisplay"]={0,"GuiObject",{{"ResampleMode","12"},{"ScaleType","12"},{"TileSize","07"},{"VideoColor3","0c"},{"VideoRectOffset","0d"},{"VideoRectSize","0d"},{"VideoTransparency","04"}}},
["VideoFrame"]={0,"GuiObject",{{"InternalVideoUsage","12",1},{"InternalVideoUsageLabel","01",1},{"Looped","02"},{"MaximumResolution","12",1},{"Playing","02"},{"RollOffMaxDistance","04"},{"RollOffMinDistance","04"},{"RollOffMode","12"},{"TimePosition","05"},{"VideoContent","22"},{"Volume","04"}}},
["VideoScreenCaptureService"]={1,"Instance",{}},
["VideoService"]={1,"Instance",{}},
["ViewportCamera"]={0,"Camera",{}},
["ViewportFrame"]={0,"GuiObject",{{"Ambient","0c"},{"CameraCFrame","10",1},{"CameraFieldOfView","04",1},{"ImageColor3","0c"},{"ImageTransparency","04"},{"LightColor","0c"},{"LightDirection","0e"}}},
["VirtualFileSystem"]={1,"Instance",{}},
["VirtualInputManager"]={1,"Instance",{}},
["VirtualUser"]={1,"Instance",{}},
["VisibilityCheckDispatcher"]={1,"Instance",{}},
["Visit"]={1,"Instance",{}},
["VisualizationModeService"]={1,"Instance",{}},
["VoiceChatInternal"]={1,"Instance",{}},
["VoiceChatService"]={1,"Instance",{{"DefaultDistanceAttenuation","12"},{"EnableDefaultVoice","02"},{"EnableVoiceVolumeControls","12"},{"UseAudioApi","12"}}},
["WebSocketService"]={1,"Instance",{}},
["WebViewService"]={1,"Instance",{}},
["WedgePart"]={0,"FormFactorPart",{}},
["Weld"]={0,"JointInstance",{}},
["WeldConstraint"]={0,"Instance",{{"CFrame0","10",1},{"Part0Internal","13","Part0"},{"Part1Internal","13","Part1"},{"State","03",1}}},
["WindowProtocolService"]={1,"Instance",{}},
["Workspace"]={1,"WorldRoot",{{"AirDensity","04"},{"AirTurbulenceIntensity","04"},{"AllowThirdPartySales","02"},{"AuthorityMode","12"},{"AvatarUnificationMode","12",1},{"ClientAnimatorThrottling","12"},{"CollisionGroups","01",1},{"CurrentCamera","13"},{"DistributedGameTime","05"},{"EnableSLIMAvatars","12",1},{"ExpandedTerrain","12",1},{"ExplicitAutoJoints","02",1},{"FallHeightEnabled","02"},{"FallenPartsDestroyHeight","04"},{"FluidForces","12",1},{"GlobalWind","0e"},{"Gravity","04"},{"IKControlConstraintSupport","12",1},{"ImprovedPhysicsReplication","12",1},{"InputSinkEnabled","12"},{"LayeredClothingCacheOptimizations","12",1},{"LuauTypeCheckMode","12"},{"MapTVRemoteToGamepadKeycodes","12",1},{"MeshPartHeadsAndAccessories","12",1},{"MeshStreamingAndImprovedLods","12",1},{"ModelStreamingBehavior","12",1},{"NextGenerationPhysicsSolver","12"},{"NextGenerationReplication","12",1},{"ParticlesUseDynamicWind","12",1},{"PathfindingUseImprovedSearch","12",1},{"PhysicsSteppingMethod","12",1},{"PlayerCharacterDestroyBehavior","12",1},{"PlayerScriptsUseInputActionSystem","12"},{"PredictiveStreamingMode","12"},{"RejectCharacterDeletions","12",1},{"RenderingCacheOptimizations","12",1},{"ReplicationFrequency","12"},{"ReplicationThroughput","12"},{"Retargeting","12"},{"SandboxedInstanceMode","12",1},{"SignalBehavior2","12","SignalBehavior",1},{"StreamOutBehavior","12"},{"StreamingAdaptiveRadius","02"},{"StreamingEnabled","02"},{"StreamingIntegrityMode","12"},{"StreamingMinRadius","03"},{"StreamingTargetRadius","03"},{"TerrainWeldsFixed","02",1},{"TouchEventsUseCollisionGroups","12",1},{"TouchesUseCollisionGroups","02",1},{"UseFixedSimulation","12",1},{"UseNewLuauTypeSolver","12",1},{"ValidateEnabledProximityPrompt","12",1}}},
["WorldRoot"]={0,"Model",{{"AutoSimulate","02",1},{"CollisionGroupData","01",1},{"GravityDirection","0e",1},{"SimulationRate","04",1},{"Wind","04",1},{"WindDirection","0e",1}}},
["WrapContentProvider"]={1,"CacheableContentProvider",{}},
-- B1 fidelity additions (A1 §1.1): Content-bearing classes missing from the
-- generated subset + their superclass-chain ancestors, rows generated from
-- the pinned database.json with the same rules verified byte-exact against
-- the Decal/Sky/Sound rows above (Serializes/SerializesAs only; Migrate
-- sources and DoesNotSerialize rows excluded; Hidden -> trailing 1).
-- Decal.TexturePack 0x01 suppressed above: patches/decal.yml has NO
-- TexturePack entry (checked), so suppress-by-default per A1 §1.3 --
-- emitting both TexturePack (0x01) and TexturePackContent (0x22) would
-- double-emit one asset.
["AnimationPlayer"]={0,"Instance",{{"AnimationContent","22"},{"AutoPlay","02"},{"Enabled","02"},{"Loop","02"},{"ParametersSerialize","01",1},{"Speed","04"},{"Track","01"}}},
["AudioPlayer"]={0,"Instance",{{"AudioContent","22"},{"AutoLoad","02"},{"AutoPlay","02"},{"LoopRegion","17"},{"Looping","02"},{"PlaybackRegion","17"},{"PlaybackSpeed","05"},{"TimePosition","05"},{"Volume","04"}}},
["BackpackItem"]={0,"Model",{{"TextureContent","22"}}},
["BaseWrap"]={0,"Instance",{{"CageMeshContent","22"},{"CageOrigin","10"},{"HSRContent","22"},{"HSRData","1c",1},{"HSRMeshIdData","1c",1},{"ImportOrigin","10"},{"TemporaryCageMeshContent","22",1}}},
["CharacterAppearance"]={0,"Instance",{}},
["CharacterMesh"]={0,"CharacterAppearance",{{"BaseTextureContent","22"},{"BodyPart","12"},{"MeshContent","22"},{"OverlayTextureContent","22"}}},
["ClickDetector"]={0,"Instance",{{"CursorIconContent","22"},{"MaxActivationDistance","04"}}},
["Clothing"]={0,"CharacterAppearance",{{"Color3","0c"}}},
["DataModelMesh"]={0,"Instance",{{"Offset","0e"},{"Scale","0e"},{"VertexColor","0e"}}},
["DragDetector"]={0,"ClickDetector",{{"ActivatedCursorIconContent","22"},{"ApplyAtCenterOfMass","02"},{"DragFrame","10"},{"DragStyle","12"},{"Enabled","02"},{"GamepadModeSwitchKeyCode","12"},{"KeyboardModeSwitchKeyCode","12"},{"MaxDragAngle","04"},{"MaxDragTranslation","0e"},{"MaxForce","04"},{"MaxTorque","04"},{"MinDragAngle","04"},{"MinDragTranslation","0e"},{"Orientation","0e"},{"PermissionPolicy","12"},{"ReferenceInstance","13"},{"ResponseStyle","12"},{"Responsiveness","04"},{"RunLocally","02"},{"TrackballRadialPullFactor","04"},{"TrackballRollFactor","04"},{"VRSwitchKeyCode","12"}}},
["FileMesh"]={0,"DataModelMesh",{{"MeshContent","22"},{"TextureContent","22"}}},
["GuiBase3d"]={0,"GuiBase",{{"Color3","0c"},{"Transparency","04"},{"Visible","02"}}},
["HandleAdornment"]={0,"PVAdornment",{{"AdornCullingMode","12"},{"AlwaysOnTop","02"},{"CFrame","10"},{"SizeRelativeOffset","0e"},{"ZIndex","03"}}},
["ImageHandleAdornment"]={0,"HandleAdornment",{{"DoubleSided","02"},{"ImageContent","22"},{"Size","0d"}}},
["InputBinding"]={0,"Instance",{{"Backward","12"},{"ClampMagnitudeToOne","02"},{"Deadzone","17"},{"DisplayImage","22"},{"DisplayName","01"},{"Down","12"},{"Forward","12"},{"KeyCode","12"},{"Left","12"},{"PointerIndex","03"},{"PressedThreshold","04"},{"PrimaryModifier","12"},{"ReleasedThreshold","04"},{"ResponseCurve","04"},{"Right","12"},{"Scale","04"},{"SecondaryModifier","12"},{"Type","12"},{"UIButton","13"},{"UIModifier","13"},{"Up","12"},{"Vector2Scale","0d"},{"Vector3Scale","0e"}}},
["MaterialVariant"]={0,"Instance",{{"AlphaMode","12"},{"BaseMaterial","12"},{"ColorMapContent","22"},{"CustomPhysicalProperties","19"},{"EmissiveMaskContent","22"},{"EmissiveStrength","04"},{"EmissiveTint","0c"},{"MaterialPattern","12"},{"MetalnessMapContent","22"},{"NormalMapContent","22"},{"RoughnessMapContent","22"},{"StudsPerTile","04"},{"TexturePackContent","22",1}}},
["Mouse"]={0,"Instance",{{"IconContent","22"},{"TargetFilter","13"}}},
["PVAdornment"]={0,"GuiBase3d",{{"Adornee","13"}}},
["PackageLink"]={0,"Instance",{{"AutoUpdate","02"},{"DefaultName","01"},{"ModifiedState","03",1},{"PackageContentSerialize","22","PackageContent",1},{"SerializedDefaultAttributes","01"},{"VersionIdSerialize","1b",1}}},
["Pants"]={0,"Clothing",{{"PantsTemplateContent","22"}}},
["ParticleEmitter2D"]={0,"Instance",{{"Acceleration","0d"},{"AlphaErosion","15"},{"BaseWarpStrength","15"},{"Blend","04"},{"Brightness","04"},{"Color","16"},{"DetailContent","22"},{"DetailEnabled","02"},{"DetailRotSpeed","17"},{"DetailRotation","17"},{"DetailScrollSpeedX","15"},{"DetailScrollSpeedY","15"},{"DetailSize","15"},{"DetailSquash","15"},{"DetailWarpStrength","15"},{"Drag","04"},{"EmissionAngle","04"},{"EmissionMode","12"},{"EmissionOffset","0d"},{"EmissionSpread","0d"},{"Enabled","02"},{"FlipbookBlendFrames","02"},{"FlipbookFramerate","17"},{"FlipbookLayout","12"},{"FlipbookMode","12"},{"FlipbookSizeX","03"},{"FlipbookSizeY","03"},{"FlipbookStartRandom","02"},{"Lifetime","17"},{"LightInfluence","04"},{"LockedToParent","02"},{"Rate","04"},{"RotSpeed","17"},{"Rotation","17"},{"Size","15"},{"Speed","17"},{"SpreadAngle","04"},{"Squash","15"},{"TextureContent","22"},{"TimeScale","04"},{"Transparency","15"},{"WarpContent","22"},{"WarpEnabled","02"},{"WarpRotSpeed","17"},{"WarpRotation","17"},{"WarpScrollSpeedX","15"},{"WarpScrollSpeedY","15"},{"WarpSize","15"},{"WarpSquash","15"},{"ZIndex","03"}}},
["ScreenshotHud"]={0,"Instance",{{"CameraButtonIconContent","22"},{"CameraButtonPosition","07"},{"CloseButtonPosition","07"},{"CloseWhenScreenshotTaken","02"},{"ExperienceNameOverlayEnabled","02",1},{"HideCoreGuiForCaptures","02"},{"HidePlayerGuiForCaptures","02"},{"OverlayFont","12",1},{"UsernameOverlayEnabled","02",1},{"Visible","02"}}},
["Shirt"]={0,"Clothing",{{"ShirtTemplateContent","22"}}},
["ShirtGraphic"]={0,"CharacterAppearance",{{"Color3","0c"},{"TextureContent","22"}}},
["SpecialMesh"]={0,"FileMesh",{{"MeshType","12"}}},
["SurfaceAppearance"]={0,"Instance",{{"AlphaMode","12"},{"Color","0c"},{"ColorMapContent","22"},{"EmissiveMaskContent","22"},{"EmissiveStrength","04"},{"EmissiveTint","0c"},{"MetalnessMapContent","22"},{"NormalMapContent","22"},{"ResampleMode","12"},{"RoughnessMapContent","22"},{"SurfaceSlot","03"},{"TexturePackContent","22"}}},
["TerrainDetail"]={0,"Instance",{{"ColorMapContent","22"},{"EmissiveMaskContent","22"},{"EmissiveStrength","04"},{"EmissiveTint","0c"},{"Face","12"},{"MaterialPattern","12"},{"MetalnessMapContent","22"},{"NormalMapContent","22"},{"RoughnessMapContent","22"},{"StudsPerTile","04"},{"TexturePackContent","22",1}}},
["TextDocument"]={0,"Instance",{{"TextContent","22"}}},
["VideoPlayer"]={0,"Instance",{{"InternalVideoUsage","12",1},{"InternalVideoUsageLabel","01",1},{"Looping","02"},{"MaximumResolution","12",1},{"PlaybackSpeed","04"},{"TimePosition","05"},{"VideoContent","22"},{"Volume","04"}}},
["WrapLayer"]={0,"BaseWrap",{{"AutoSkin","12"},{"BindOffset","10"},{"Enabled","02"},{"NonUniformScaleContent","22"},{"Order","03"},{"Puffiness","04"},{"ReferenceMeshContent","22"},{"ReferenceOrigin","10"},{"RotateUniformScaleContent","22"},{"ShrinkFactor","04"},{"TargetShaping","04"},{"TemporaryReferenceMeshContent","22",1},{"UniformScaleContent","22"}}},
["WrapTextureTransfer"]={0,"Instance",{{"ReferenceCageMeshContent","22"},{"UVMaxBound","0d"},{"UVMinBound","0d"}}},
}
local siMergedCache = {}
local function siMergedProps(className)
  local cached = siMergedCache[className]
  if cached ~= nil then return cached end
  local entry = SI_DB[className]
  local result = nil
  if entry == nil then
    result = {
      known = false,
      service = false,
      props = {
        { "Name", "01" },
        { "archivable", "02", "Archivable" },
      },
    }
  else
    local chain = {}
    local cur = className
    local guard = 0
    while cur ~= nil and cur ~= "" and guard < 32 do
      guard = guard + 1
      local e = SI_DB[cur]
      if e == nil then break end
      table.insert(chain, 1, e)
      cur = e[2]
    end
    local props = {}
    local posBySerial = {}
    for ci = 1, #chain do
      local own = chain[ci][3] or {}
      for pi = 1, #own do
        local prop = own[pi]
        local serial = prop[1]
        if posBySerial[serial] ~= nil then
          props[posBySerial[serial]] = prop
        else
          posBySerial[serial] = #props + 1
          props[#props + 1] = prop
        end
      end
    end
    -- Binary type correction (Studio-verified, chunks #1452 Terrain and
    -- #1573 Part): the generated DB's BasePart Color row carries the
    -- Color3uint8 alias type (0x1a, from the XML-era SerializesAs patch),
    -- but Studio's binary reflection serializes Color properties as
    -- Color3 (0x0c) on ALL BasePart subclasses ("Unexpected format 26
    -- (expected 12)"). Retype every 0x1a merged prop to 0x0c at this
    -- merge layer (read name preserved; Color3uint8 reads back a Color3).
    -- XML mode likewise uses the Color3 element (the prop's DB datatype).
    for i = 1, #props do
      local prop = props[i]
      if prop[2] == "1a" then
        props[i] = { prop[1], "0c", prop[3], prop[4] }
      end
    end
    result = { known = true, service = entry[1] == 1, props = props }
  end
  -- Script-class Source guarantee (merge layer): DB chain gaps must never
  -- silently drop Source for Script/LocalScript/ModuleScript (live audit:
  -- ModuleScript branched from LuaSourceContainer, outside the old
  -- BaseScript-rooted DB subset, and shipped with only Name+archivable).
  if isScriptClass(className) then
    local hasSource = false
    for i = 1, #result.props do
      if result.props[i][1] == "Source" then hasSource = true break end
    end
    if not hasSource then
      result.props[#result.props + 1] = { "Source", "01" }
    end
  end
  -- Decal.TexturePack double-emit guard (A1 §1.3 flag): patches/decal.yml
  -- has no TexturePack entry, so suppress-by-default -- if a merged class
  -- carries both TexturePack (0x01) and TexturePackContent (0x22), drop
  -- the legacy string row (one asset, one wire PROP, type 0x22).
  do
    local hasPackContent = false
    local packIdx = nil
    for i = 1, #result.props do
      if result.props[i][1] == "TexturePackContent" and result.props[i][2] == "22" then hasPackContent = true end
      if result.props[i][1] == "TexturePack" and result.props[i][2] == "01" then packIdx = i end
    end
    if hasPackContent and packIdx ~= nil then
      local kept = {}
      for i = 1, #result.props do
        if i ~= packIdx then kept[#kept + 1] = result.props[i] end
      end
      result.props = kept
    end
  end
  -- AttributesSerialize injection (A2 §5.1): every class (known or
  -- unknown fallback) gains the String-type blob PROP; the generated DB
  -- excludes it (Instance entry). readColumnValue special-cases it --
  -- inst.AttributesSerialize is never read directly (NotScriptable).
  do
    local hasAttrs = false
    for i = 1, #result.props do
      if result.props[i][1] == "AttributesSerialize" then hasAttrs = true break end
    end
    if not hasAttrs then
      result.props[#result.props + 1] = { "AttributesSerialize", "01" }
    end
  end
  siMergedCache[className] = result
  return result
end

local function siReadPropValue(inst, prop, ctx)
  local serial = prop[1]
  local readName = prop[3]
  if type(readName) ~= "string" or readName == "" then readName = serial end
  local ok, v = pcall(function() return inst[readName] end)
  if ok then return true, v end
  -- DB rows are {serial,tid,readName?,hidden?}; when readName equals the
  -- serial name the generator emits {serial,tid,1} with hidden in slot 3.
  if (prop[4] == 1 or prop[3] == 1) and ctx.hiddenFn ~= nil then
    local okH, vh = pcall(ctx.hiddenFn, inst, readName)
    if okH then return true, vh end
    ctx.skipped.hiddenReadFailed = ctx.skipped.hiddenReadFailed + 1
    return false, nil
  end
  ctx.skipped.propReadFailed = ctx.skipped.propReadFailed + 1
  return false, nil
end

local function siProgress(ctx, phase)
  local now = osClockMs()
  if ctx.lastProgressMs ~= nil and now - ctx.lastProgressMs < 250 then return end
  if ctx.progressSent ~= nil and ctx.progressSent >= 200 then return end
  ctx.lastProgressMs = now
  ctx.progressSent = (ctx.progressSent or 0) + 1
  local msg = {
    kind = "saveinstance_progress",
    exportId = ctx.exportId,
    phase = phase or ctx.progressPhase or "serialize",
    instancesDone = ctx.progressDone or 0,
    bytesWritten = ctx.bytesEmitted or 0,
    elapsedMs = math.floor(now - (ctx.startMs or now)),
  }
  if ctx.records ~= nil then msg.instancesTotal = #ctx.records end
  if ctx.currentColumn ~= nil then msg.column = ctx.currentColumn end
  if ctx.scripts ~= nil then msg.scriptsDone = (ctx.scripts.decompiled or 0) + (ctx.scripts.dedupHits or 0) end
  spawnThread(function()
    pcall(httpPostJson, "/log", {
      level = "info",
      client_key = CLIENT_KEY,
      message = jsonEncode(msg),
    })
  end)
end

local function siCheckDeadline(ctx)
  if osClockMs() - ctx.startMs > ctx.timeBudgetMs then
    siFailThrow("timeout", "time_budget")
  end
end

local function siMakeYieldSlice(ctx)
  if ctx.transport == "job-chunks" then
    return function()
      coroutine.yield("")
    end
  end
  -- NOTE: waitSeconds(0) returns WITHOUT yielding (sec <= 0 early-out in
  -- the main chunk), which busy-spins the decompile race and starves the
  -- spawned child (live-verified: 55M spin iterations, never completes).
  -- A real TASK.wait() is required here.
  return function()
    if TASK ~= nil and isFunctionValue(safeIndex(TASK, "wait")) then
      pcall(function() TASK.wait() end)
      return
    end
    waitSeconds(0.001)
  end
end

local function siSliceTick(ctx, state)
  state.sinceYield = state.sinceYield + 1
  if state.sinceYield >= 2000 then
    state.sinceYield = 0
    state.lastYieldMs = osClockMs()
    siCheckDeadline(ctx)
    siProgress(ctx, ctx.progressPhase)
    ctx.yieldSlice()
  elseif state.sinceYield % 256 == 0 then
    siCheckDeadline(ctx)
    if osClockMs() - (state.lastYieldMs or 0) >= 16 then
      state.lastYieldMs = osClockMs()
      siProgress(ctx, ctx.progressPhase)
      ctx.yieldSlice()
    end
  end
end

local function siHistogram(ctx)
  local byClass = {}
  local total = 0
  local counted = 0
  if ctx.records ~= nil then
    total = #ctx.records
    for i = 1, total do
      if counted >= ctx.maxInstances then break end
      local cn = ctx.records[i].className
      byClass[cn] = (byClass[cn] or 0) + 1
      counted = counted + 1
    end
  elseif GAME ~= nil then
    local stack = { GAME }
    local seen = {}
    while #stack > 0 do
      if counted >= ctx.maxInstances then break end
      local inst = stack[#stack]
      stack[#stack] = nil
      if inst ~= GAME and not seen[inst] then
        seen[inst] = true
        local cn = instanceClass(inst)
        byClass[cn] = (byClass[cn] or 0) + 1
        counted = counted + 1
      end
      local kids = readonlyChildren(inst)
      for i = #kids, 1, -1 do stack[#stack + 1] = kids[i] end
    end
    total = counted
  end
  return { total = total, counted = counted, capped = counted < total, byClass = byClass }
end

-- Shared typed taxonomy (export + retrieve, design section 5.7):
-- "too_large" | "timeout" | "invalid_argument" | "not_found" | "io".
-- Export paths emit the first three plus "io"; "not_found" is retrieve-side.
local function siFailureResult(ctx, code, reason, attempts)
  -- Phantom-partial guard: only claim an artifact path once at least one
  -- slice has actually flushed (firstWrite cleared); bytesWritten counts
  -- flushed bytes only, never buffered-but-unwritten bytes. When the
  -- executor proves isfile, existence is verified before reporting.
  -- Final-path cleanup: artifacts now write DIRECTLY to the final
  -- .rbxl/.rbxm path, so on failure remove the truncated file best-effort
  -- (scan-gated delfile) instead of leaving a partial file at a
  -- user-facing final path. Partial info below then honestly reports
  -- existence after cleanup.
  if ctx.transport == "fs" and ctx.artifactPath ~= nil and ctx.firstWrite == false then
    local delfileFn = resolveName("delfile")
    if isFunctionValue(delfileFn) then
      local okDel, delRes = pcall(delfileFn, ctx.artifactPath)
      if not okDel or delRes == false then
        -- Executor refused the delete (returns false): truncate then retry
        -- once so no truncated artifact survives at the final path if we
        -- can help it; existence is re-verified below regardless.
        if ctx.writeFn ~= nil then pcall(ctx.writeFn, ctx.artifactPath, "") end
        pcall(delfileFn, ctx.artifactPath)
      end
    end
  end
  local partial = nil
  if ctx.transport == "fs" and ctx.artifactPath ~= nil and ctx.firstWrite == false and (ctx.bytesFlushed or 0) > 0 then
    local exists = true
    local isfileFn = resolveName("isfile")
    if isFunctionValue(isfileFn) then
      local okF, isF = pcall(isfileFn, ctx.artifactPath)
      if okF then exists = isF == true end
    end
    if exists then
      partial = { artifactPath = ctx.artifactPath, bytesWritten = ctx.bytesFlushed or 0, exists = exists }
    end
  end
  local out = {
    ok = false,
    code = code,
    reason = reason,
    exportId = ctx.exportId,
    engine = ctx.engine or "builtin",
    attempts = attempts or {},
    partial = partial,
    histogram = siHistogram(ctx),
  }
  if ctx.mismatch ~= nil then
    out.detail = ctx.mismatch
    out.mismatch = ctx.mismatch
  end
  if ctx.progressPhase ~= nil then
    out.progress = {
      phase = ctx.progressPhase,
      instancesDone = ctx.progressDone or 0,
      instancesTotal = (ctx.records ~= nil) and #ctx.records or nil,
      bytesWritten = ctx.bytesEmitted or 0,
      elapsedMs = math.floor(osClockMs() - ctx.startMs),
    }
  end
  return out
end

-- Sinks ------------------------------------------------------------------
local function siWriteSlice(ctx, chunk)
  -- Executor write/append may report failure by RETURNING false (pcall
  -- still succeeds) instead of throwing; treat res==false as failure so
  -- lost slices are never silently skipped (live-verified dropped flush).
  local okCall, res
  if not ctx.firstWrite then
    okCall, res = pcall(ctx.appendFn, ctx.artifactPath, chunk)
  else
    okCall, res = pcall(ctx.writeFn, ctx.artifactPath, chunk)
    if okCall and res ~= false then ctx.firstWrite = false end
  end
  return okCall and res ~= false
end

local function siSinkEmit(ctx, s)
  if type(s) ~= "string" or s == "" then return end
  -- Bound every sink part: a single huge emit (e.g. a 200MB Source column
  -- framed as one string) must be sliced before buffering/flushing, or
  -- table.concat copies it several times over and executor writes fail.
  local sliceMax = (ctx.transport == "job-chunks") and ctx.chunkTarget or ctx.chunkBytes
  if sliceMax ~= nil and sliceMax > 0 and #s > sliceMax then
    local at = 1
    while at <= #s do
      siSinkEmit(ctx, string.sub(s, at, at + sliceMax - 1))
      at = at + sliceMax
    end
    return
  end
  ctx.bytesEmitted = (ctx.bytesEmitted or 0) + #s
  if ctx.bytesEmitted > ctx.maxBytes then
    siFailThrow("too_large", "max_bytes")
  end
  if ctx.transport == "job-chunks" then
    ctx.sinkParts[#ctx.sinkParts + 1] = s
    ctx.sinkBytes = ctx.sinkBytes + #s
    while ctx.sinkBytes >= ctx.chunkTarget do
      local joined = table.concat(ctx.sinkParts)
      local piece = string.sub(joined, 1, ctx.chunkTarget)
      local rest = string.sub(joined, ctx.chunkTarget + 1)
      ctx.sinkParts = {}
      ctx.sinkBytes = #rest
      if #rest > 0 then ctx.sinkParts[1] = rest end
      ctx.bytesFlushed = (ctx.bytesFlushed or 0) + #piece
      coroutine.yield(piece)
    end
    return
  end
  ctx.sinkParts[#ctx.sinkParts + 1] = s
  ctx.sinkBytes = ctx.sinkBytes + #s
  if ctx.sinkBytes >= ctx.chunkBytes then
    local chunk = table.concat(ctx.sinkParts)
    ctx.sinkParts = {}
    ctx.sinkBytes = 0
    if not siWriteSlice(ctx, chunk) then siFailThrow("io", "fs_write_failed") end
    ctx.bytesFlushed = (ctx.bytesFlushed or 0) + #chunk
    ctx.yieldSlice()
  end
end

local function siSinkFlush(ctx)
  if ctx.transport == "job-chunks" then
    if ctx.sinkBytes > 0 then
      local piece = table.concat(ctx.sinkParts)
      ctx.sinkParts = {}
      ctx.sinkBytes = 0
      ctx.bytesFlushed = (ctx.bytesFlushed or 0) + #piece
      coroutine.yield(piece)
    end
    return
  end
  if ctx.sinkBytes == 0 and not ctx.firstWrite then return end
  local chunk = table.concat(ctx.sinkParts)
  ctx.sinkParts = {}
  ctx.sinkBytes = 0
  if not siWriteSlice(ctx, chunk) then siFailThrow("io", "fs_write_failed") end
  ctx.bytesFlushed = (ctx.bytesFlushed or 0) + #chunk
end

local function siEmitChunk(ctx, name, data)
  -- Chunk names are exactly 4 bytes (zero-padded): "END" must be emitted
  -- as "END\0". Without padding the END header is 15 bytes, shifting both
  -- length fields (Studio: compressed size 150994944 = 0x09000000).
  local name4 = string.sub(name .. "\0\0\0\0", 1, 4)
  local framed = name4 .. siU32LE(0) .. siU32LE(#data) .. string.rep("\0", 4) .. data
  siSinkEmit(ctx, framed)
end

-- Header-only emit for streamed columns: total uncompressed length is
-- known upfront, values follow via siSinkEmit in bounded slices.
local function siEmitChunkHeader(ctx, name, totalLen)
  local name4 = string.sub(name .. "\0\0\0\0", 1, 4)
  siSinkEmit(ctx, name4 .. siU32LE(0) .. siU32LE(totalLen) .. string.rep("\0", 4))
end

-- XML helpers --------------------------------------------------------------
local function siXmlEscape(s)
  s = tostringSafe(s)
  s = string.gsub(s, "&", "&amp;")
  s = string.gsub(s, "<", "&lt;")
  s = string.gsub(s, ">", "&gt;")
  s = string.gsub(s, '"', "&quot;")
  return s
end

local function siXmlProp(ctx, serial, typeId, v, inst, className)
  local nameAttr = ' name="' .. siXmlEscape(serial) .. '"'
  if serial == "Source" and isScriptClass(className) then
    return "<ProtectedString" .. nameAttr .. "><![CDATA[" .. string.gsub(tostringSafe(v), "%]%]>", "]]]]><![CDATA[>") .. "]]></ProtectedString>"
  end
  if typeId == "01" then
    return "<string" .. nameAttr .. ">" .. siXmlEscape(tostringSafe(v)) .. "</string>"
  elseif typeId == "02" then
    return "<bool" .. nameAttr .. ">" .. (v == true and "true" or "false") .. "</bool>"
  elseif typeId == "03" then
    return "<int" .. nameAttr .. ">" .. tostring(math.floor(siNum(v))) .. "</int>"
  elseif typeId == "04" then
    return "<float" .. nameAttr .. ">" .. tostring(siNum(v)) .. "</float>"
  elseif typeId == "05" then
    return "<double" .. nameAttr .. ">" .. tostring(siNum(v)) .. "</double>"
  elseif typeId == "06" then
    local sc, off = siUDim(v)
    return "<UDim" .. nameAttr .. "><XS>" .. tostring(sc) .. "</XS><XO>" .. tostring(off) .. "</XO></UDim>"
  elseif typeId == "07" then
    local xs, ys, xo, yo = siUDim2Parts(v)
    return "<UDim2" .. nameAttr .. "><XS>" .. tostring(xs) .. "</XS><XO>" .. tostring(xo) .. "</XO><YS>" .. tostring(ys) .. "</YS><YO>" .. tostring(yo) .. "</YO></UDim2>"
  elseif typeId == "08" then
    local ox, oy, oz = siVec3(siComp(v, "Origin"))
    local dx, dy, dz = siVec3(siComp(v, "Direction"))
    return "<Ray" .. nameAttr .. "><origin><X>" .. tostring(ox) .. "</X><Y>" .. tostring(oy) .. "</Y><Z>" .. tostring(oz) .. "</Z></origin><direction><X>" .. tostring(dx) .. "</X><Y>" .. tostring(dy) .. "</Y><Z>" .. tostring(dz) .. "</Z></direction></Ray>"
  elseif typeId == "09" then
    return "<Faces" .. nameAttr .. "><faces>" .. tostring(siFacesByte(v) or 0) .. "</faces></Faces>"
  elseif typeId == "0a" then
    return "<Axes" .. nameAttr .. "><axes>" .. tostring(siAxesByte(v) or 0) .. "</axes></Axes>"
  elseif typeId == "0b" then
    local num = v
    if type(v) ~= "number" then num = siNum(siComp(v, "Number")) end
    return "<int" .. nameAttr .. ">" .. tostring(math.floor(num)) .. "</int>"
  elseif typeId == "0c" then
    return "<Color3" .. nameAttr .. "><R>" .. tostring(siNum(siComp(v, "R"))) .. "</R><G>" .. tostring(siNum(siComp(v, "G"))) .. "</G><B>" .. tostring(siNum(siComp(v, "B"))) .. "</B></Color3>"
  elseif typeId == "1a" then
    local r, g, b = siColor3Bytes255(v)
    return "<Color3uint8" .. nameAttr .. ">" .. tostring(r * 65536 + g * 256 + b) .. "</Color3uint8>"
  elseif typeId == "0d" then
    local x, y = siVec2(v)
    return "<Vector2" .. nameAttr .. "><X>" .. tostring(x) .. "</X><Y>" .. tostring(y) .. "</Y></Vector2>"
  elseif typeId == "0e" then
    local x, y, z = siVec3(v)
    return "<Vector3" .. nameAttr .. "><X>" .. tostring(x) .. "</X><Y>" .. tostring(y) .. "</Y><Z>" .. tostring(z) .. "</Z></Vector3>"
  elseif typeId == "10" then
    local c = siCFrameComponents(v)
    local tags = { "R00", "R01", "R02", "R10", "R11", "R12", "R20", "R21", "R22" }
    local body = "<X>" .. tostring(c[1]) .. "</X><Y>" .. tostring(c[2]) .. "</Y><Z>" .. tostring(c[3]) .. "</Z>"
    for i = 1, 9 do body = body .. "<" .. tags[i] .. ">" .. tostring(c[3 + i]) .. "</" .. tags[i] .. ">" end
    return "<CoordinateFrame" .. nameAttr .. ">" .. body .. "</CoordinateFrame>"
  elseif typeId == "12" then
    return "<token" .. nameAttr .. ">" .. tostring(siEnumNumber(v)) .. "</token>"
  elseif typeId == "13" then
    if type(v) == "number" then
      if v < 0 then return "<Ref" .. nameAttr .. "><null></null></Ref>" end
      return "<Ref" .. nameAttr .. ">RBX" .. tostring(math.floor(v)) .. "</Ref>"
    end
    local ref = ctx.refByInst[v]
    if ref == nil then return "<Ref" .. nameAttr .. "><null></null></Ref>" end
    return "<Ref" .. nameAttr .. ">RBX" .. tostring(ref) .. "</Ref>"
  elseif typeId == "14" then
    local x, y, z = siVec3(v)
    return "<Vector3int16" .. nameAttr .. "><X>" .. tostring(math.floor(x)) .. "</X><Y>" .. tostring(math.floor(y)) .. "</Y><Z>" .. tostring(math.floor(z)) .. "</Z></Vector3int16>"
  elseif typeId == "15" then
    local kps = siComp(v, "Keypoints")
    if type(kps) ~= "table" then kps = {} end
    local nums = {}
    for j = 1, #kps do
      nums[#nums + 1] = tostring(siNum(siComp(kps[j], "Time")))
      nums[#nums + 1] = tostring(siNum(siComp(kps[j], "Value")))
      nums[#nums + 1] = tostring(siNum(siComp(kps[j], "Envelope")))
    end
    return "<NumberSequence" .. nameAttr .. ">" .. table.concat(nums, " ") .. " </NumberSequence>"
  elseif typeId == "16" then
    local kps = siComp(v, "Keypoints")
    if type(kps) ~= "table" then kps = {} end
    local nums = {}
    for j = 1, #kps do
      local cv = siComp(kps[j], "Value")
      nums[#nums + 1] = tostring(siNum(siComp(kps[j], "Time")))
      nums[#nums + 1] = tostring(siNum(siComp(cv, "R")))
      nums[#nums + 1] = tostring(siNum(siComp(cv, "G")))
      nums[#nums + 1] = tostring(siNum(siComp(cv, "B")))
      nums[#nums + 1] = tostring(siNum(siComp(kps[j], "Envelope")))
    end
    return "<ColorSequence" .. nameAttr .. ">" .. table.concat(nums, " ") .. " </ColorSequence>"
  elseif typeId == "17" then
    return "<NumberRange" .. nameAttr .. ">" .. tostring(siNum(siComp(v, "Min"))) .. " " .. tostring(siNum(siComp(v, "Max"))) .. " </NumberRange>"
  elseif typeId == "18" then
    local mnx, mny = siVec2(siComp(v, "Min"))
    local mxx, mxy = siVec2(siComp(v, "Max"))
    return "<Rect2D" .. nameAttr .. "><min><X>" .. tostring(mnx) .. "</X><Y>" .. tostring(mny) .. "</Y></min><max><X>" .. tostring(mxx) .. "</X><Y>" .. tostring(mxy) .. "</Y></max></Rect2D>"
  elseif typeId == "19" then
    if v == nil or v == false then
      return "<PhysicalProperties" .. nameAttr .. "><CustomPhysics>false</CustomPhysics></PhysicalProperties>"
    end
    local absorb = siComp(v, "AcousticAbsorption")
    local body = "<CustomPhysics>true</CustomPhysics>"
      .. "<Density>" .. tostring(siNum(siComp(v, "Density"))) .. "</Density>"
      .. "<Friction>" .. tostring(siNum(siComp(v, "Friction"))) .. "</Friction>"
      .. "<Elasticity>" .. tostring(siNum(siComp(v, "Elasticity"))) .. "</Elasticity>"
      .. "<FrictionWeight>" .. tostring(siNum(siComp(v, "FrictionWeight"))) .. "</FrictionWeight>"
      .. "<ElasticityWeight>" .. tostring(siNum(siComp(v, "ElasticityWeight"))) .. "</ElasticityWeight>"
    if type(absorb) == "number" then body = body .. "<AcousticAbsorption>" .. tostring(absorb) .. "</AcousticAbsorption>" end
    return "<PhysicalProperties" .. nameAttr .. ">" .. body .. "</PhysicalProperties>"
  elseif typeId == "1b" then
    return "<int64" .. nameAttr .. ">" .. tostring(math.floor(siNum(v))) .. "</int64>"
  elseif typeId == "1c" then
    local s = v
    if type(s) ~= "string" then s = tostringSafe(s) end
    local idx = ctx.sstrIndex[s]
    if idx == nil then idx = 0 end
    return "<SharedString" .. nameAttr .. ">RBX" .. tostring(idx) .. "</SharedString>"
  elseif typeId == "1d" then
    return "<BinaryString" .. nameAttr .. ">" .. siB64Encode(tostringSafe(v)) .. "</BinaryString>"
  elseif typeId == "1e" then
    if v == nil or v == SI_ABSENT then return "<OptionalCoordinateFrame" .. nameAttr .. "><null></null></OptionalCoordinateFrame>" end
    return "<OptionalCoordinateFrame" .. nameAttr .. ">" .. siXmlProp(ctx, serial, "10", v, inst, className) .. "</OptionalCoordinateFrame>"
  elseif typeId == "1f" then
    local s = tostringSafe(v)
    s = string.gsub(s, "[^%x]", "")
    s = string.lower(s)
    if #s ~= 32 then s = string.rep("0", 32) end
    return "<UniqueId" .. nameAttr .. ">" .. s .. "</UniqueId>"
  elseif typeId == "20" then
    local fam = siComp(v, "Family")
    if type(fam) ~= "string" then fam = tostringSafe(fam) end
    local wEnum = siComp(v, "Weight")
    local sEnum = siComp(v, "Style")
    local wName = siComp(wEnum, "Name")
    local sName = siComp(sEnum, "Name")
    local wText = siEnumNumber(wEnum)
    local sText = sName or tostring(siEnumNumber(sEnum))
    if type(wName) == "string" then wText = wName end
    return "<Font" .. nameAttr .. "><Family><url>" .. siXmlEscape(fam) .. "</url></Family><Weight>" .. siXmlEscape(tostringSafe(wText)) .. "</Weight><Style>" .. siXmlEscape(tostringSafe(sText)) .. "</Style></Font>"
  elseif typeId == "22" then
    -- XML Content form (A1 §2.5): <Content><uri>/<null>, NOT legacy
    -- <ContentId><url> (that element is only for genuine 0x01 ContentId).
    local s = v
    if type(s) ~= "string" then s = "" end
    if s == "" then return "<Content" .. nameAttr .. "><null></null></Content>" end
    return "<Content" .. nameAttr .. "><uri>" .. siXmlEscape(s) .. "</uri></Content>"
  end
  return "<string" .. nameAttr .. "></string>"
end

-- Main builtin run ----------------------------------------------------------
local function siRunBuiltin(ctx)
  ctx.progressPhase = "enumerate"
  siProgress(ctx, "enumerate")
  local rootInst = ctx.rootInst
  local state = { sinceYield = 0, lastYieldMs = osClockMs() }
  local records = {}
  local refByInst = {}
  local classOrder = {}
  local classInfo = {}
  local function ensureClass(cn)
    local info = classInfo[cn]
    if info == nil then
      local merged = siMergedProps(cn)
      info = { name = cn, id = #classOrder, refs = {}, service = merged.service }
      classInfo[cn] = info
      classOrder[#classOrder + 1] = cn
      if not merged.known then ctx.skipped.unknownClass = ctx.skipped.unknownClass + 1 end
    end
    return info
  end
  ctx.refByInst = refByInst
  local rootClass = instanceClass(rootInst)
  -- Place files (root == game/DataModel): DataModel is NOT an instance in
  -- Studio-written files (verified vs rbx-dom miners-haven.rbxl fixture:
  -- no DataModel INST; services carry parent -1 in PRNT, Workspace is a
  -- root). Including DataModel made Studio try to reparent Workspace
  -- ("Parent property of Workspace is locked ... new parent NULL").
  -- So for place roots, seed enumeration with a VIRTUAL root record
  -- (ref -1, never written): its children become PRNT roots (parent -1).
  local stack
  if ctx.isPlace then
    stack = { { inst = rootInst, ref = -1, className = rootClass, parentRef = -1, children = {} } }
  else
    records[1] = { inst = rootInst, ref = 0, className = rootClass, parentRef = -1, children = {} }
    refByInst[rootInst] = 0
    ensureClass(rootClass).refs[1] = 0
    stack = { records[1] }
  end
  siSliceTick(ctx, state)
  while #stack > 0 do
    local rec = stack[#stack]
    stack[#stack] = nil
    ctx.progressDone = #records
    local kids = readonlyChildren(rec.inst)
    if kids == nil then ctx.skipped.vanished = ctx.skipped.vanished + 1 end
    kids = kids or {}
    local childRecs = {}
    for i = 1, #kids do
      local kid = kids[i]
      if isInstanceValue(kid) then
        if #records >= ctx.maxInstances then
          ctx.records = records
          siFailThrow("too_large", "max_instances")
        end
        local cn = instanceClass(kid)
        local cref = #records
        local crec = { inst = kid, ref = cref, className = cn, parentRef = rec.ref, children = {} }
        records[cref + 1] = crec
        refByInst[kid] = cref
        rec.children[#rec.children + 1] = crec
        childRecs[#childRecs + 1] = crec
        local info = ensureClass(cn)
        info.refs[#info.refs + 1] = cref
        if isScriptClass(cn) then ctx.expectedScripts = (ctx.expectedScripts or 0) + 1 end
        if cn == "Terrain" then
          -- Terrain (A3): classic SmoothGrid/PhysicsGrid/Materials raw
          -- passthrough is DB-wired + hidden-read (regression-pinned, no
          -- voxel decoding). Expanded VoxelGridAssetContentMap (0x23,
          -- opaque Data, populated surface unprobed) and MaterialColors
          -- (binary type id unspecified in the pinned spec) are NEVER
          -- faked -- honest tier2Deferred counters with A3 reasons.
          ctx.skipped.tier2Deferred.materialColors = (ctx.skipped.tier2Deferred.materialColors or 0) + 1
          local expandedPresent = nil
          if ctx.hiddenFn ~= nil then
            local okVox, vox = pcall(ctx.hiddenFn, kid, "VoxelGridAssetContentMap")
            if okVox then expandedPresent = (vox ~= nil) end
          end
          if expandedPresent ~= false then
            -- Also counts when the hidden probe is unavailable/failed:
            -- expanded absence is then unprovable, loss stays visible.
            ctx.skipped.tier2Deferred.terrainExpanded = (ctx.skipped.tier2Deferred.terrainExpanded or 0) + 1
          end
        end
        if cn == "UnionOperation" then
          ctx.skipped.tier2Deferred.unionMesh = (ctx.skipped.tier2Deferred.unionMesh or 0) + 1
        end
        -- Attributes: enumeration-time GetAttributes counting DELETED
        -- (A2 §5.4) -- it allocated a dict per instance at 156k scale and
        -- missed the root. siEncodeAttributes owns counting now.
        siSliceTick(ctx, state)
      end
    end
    for i = #childRecs, 1, -1 do stack[#stack + 1] = childRecs[i] end
  end
  ctx.records = records
  -- Post-enumeration budget rescale (A3 §1.8): expectedScripts is exact
  -- now. Auto-sentinel budgets (omitted or exactly 600000) scale to
  -- estUniques x 250ms clamped at the 3600000 hard cap; any other
  -- explicit budget is honored verbatim. Drain budget derives from the
  -- EFFECTIVE budget at this same point.
  ctx.timeBudgetRequestedMs = ctx.timeBudgetMs
  if ctx.budgetAuto and (ctx.expectedScripts or 0) > 0 then
    local estUniques = math.ceil(ctx.expectedScripts * 0.68)
    local scaledMs = estUniques * 250
    if scaledMs > ctx.timeBudgetMs then
      ctx.timeBudgetMs = math.min(scaledMs, SI_HARD_TIME_BUDGET_MS)
      ctx.scripts.budgetRescaled = true
    end
  end
  ctx.drainBudgetRemainingMs = math.min(120000, math.floor(0.2 * ctx.timeBudgetMs))
  ctx.progressDone = #records
  siProgress(ctx, "enumerate")
  ctx.progressPhase = "serialize"
  local isPlace = ctx.isPlace
  local ext
  if ctx.format == "xml" then
    ext = isPlace and ".rbxlx" or ".rbxmx"
  else
    ext = isPlace and ".rbxl" or ".rbxm"
  end
  ctx.artifactExt = ext
  if ctx.transport == "fs" then
    local hint = ctx.artifactRelHint
    if type(hint) ~= "string" or hint == "" then hint = ".roblox-mcp/exports/" .. ctx.exportId end
    hint = string.gsub(hint, "[^%w%-%_%.%/]", "_")
    -- Final artifact path always: hint..ext (.rbxl place / .rbxm model).
    -- No .partial suffix in any user-facing path (user fix); failures delete
    -- the file best-effort (see siFailureResult) so a truncated file never
    -- masquerades as a complete artifact at the final path.
    ctx.artifactPath = hint .. ext
    ctx.artifactName = string.match(ctx.artifactPath, "([^/]+)$") or (ctx.exportId .. ext)
    local slash = string.match(ctx.artifactPath, "^(.+)/[^/]+$")
    if slash ~= nil and ctx.makeFolderFn ~= nil then
      pcall(ctx.makeFolderFn, slash)
    end
  end
  local function readColumnValue(inst, className, prop, captured, hasCaptured)
    local serial = prop[1]
    local typeId = prop[2]
    if serial == "Source" and isScriptClass(className) then
      local capturedText, kind = siCaptureScript(inst, className, ctx)
      if kind == "bytecode" and ctx.format == "xml" then
        return capturedText, true, "01"
      end
      return capturedText, true, typeId
    end
    if serial == "AttributesSerialize" then
      -- A2 integration point: blob via GetAttributes (never a direct
      -- AttributesSerialize/Attributes read); binary eff-type "01"
      -- (String column), XML eff-type "1d" (BinaryString+base64, A2 §7).
      local okA, blob = pcall(siEncodeAttributes, inst, ctx)
      if not okA or type(blob) ~= "string" then
        blob = ""
        if ctx.skipped.attributesDetail ~= nil then
          ctx.skipped.attributesDetail.readFailed = ctx.skipped.attributesDetail.readFailed + 1
        end
        ctx.skipped.attributes = ctx.skipped.attributes + 1
      end
      if ctx.format == "xml" then return blob, true, "1d" end
      return blob, true, "01"
    end
    local okRead, v = siReadPropValue(inst, prop, ctx)
    if not okRead then
      if hasCaptured then return captured, true, typeId end
      return siZeroForType(typeId), true, typeId
    end
    -- Normalize accepted-nil reads (Ref unset, PhysicalProperties unset,
    -- OptionalCFrame absent): a nil stored in the values[] column would
    -- punch a hole and make #values undercount (prop_count_mismatch).
    if v == nil then
      if typeId == "13" then return -1, true, typeId, true end
      if typeId == "19" then return false, true, typeId, true end
      if typeId == "1e" then return SI_ABSENT, true, typeId, true end
      return siZeroForType(typeId), true, typeId
    end
    if typeId == "22" then
      -- Normalize BEFORE matches/captured comparison (A1 §3.2.2) so URI
      -- defaults (Sky faces, ParticleEmitter) compare deterministically;
      -- post-normalization values are always strings ("" = None).
      return siContentNormalize(v, ctx), true, typeId, true
    end
    if not siValueMatches(typeId, v) then
      ctx.skipped.typeMismatch = ctx.skipped.typeMismatch + 1
      if hasCaptured then return captured, true, typeId end
      return siZeroForType(typeId), true, typeId
    end
    return v, true, typeId, true
  end
  -- UniqueId zero check (fidelity2 B1): a 0x1f value is omittable only
  -- when provably all-zero. "" is the siZeroForType zero representation
  -- for type 1f; stringified values strip to hex digits (GUIDs may carry
  -- dashes). Anything unparseable/unprintable is NON-zero (conservative:
  -- the PROP emits exactly as today -- non-zero values are never omitted).
  local function siUniqueIdIsZero(v)
    if v == nil or v == "" or v == SI_ABSENT then return true end
    local s = v
    if type(s) ~= "string" then s = tostringSafe(s) end
    if s == "<unprintable>" then return false end
    s = string.lower(string.gsub(s, "[^%x]", ""))
    if s == "" then return false end
    for i = 1, #s do
      if string.sub(s, i, i) ~= "0" then return false end
    end
    return true
  end
  -- SSTR real MD5 (fidelity2 B1, A3 §2.3): probe crypt.hash ONCE against
  -- known MD5 vectors (scan-gated: ctx.cryptHashFn comes only from
  -- resolveName("crypt.hash") in siNewCtx). A call shape is accepted only
  -- when BOTH vectors match byte-for-byte, which kills the
  -- default-algorithm (sha256/sha384) length trap. Probe failure keeps
  -- the zero-hash deviation, reason-coded. Hashing is once per unique
  -- SSTR string (the deduped sstrList), reusing the probed shape. Today
  -- 0x1c reads collapse to "" (A3 §2.2.1) so the table usually holds only
  -- ""; the probe still decides -> MD5("") -- no entries are fabricated.
  local SI_MD5_VECTORS = {
    { "", "d41d8cd98f00b204e9800998ecf8427e" },
    { "abc", "900150983cd24fb0d6963f7d28e17f72" },
  }
  local function siMd5HexToRaw(hex)
    if type(hex) ~= "string" or #hex ~= 32 then return nil end
    local parts = {}
    for j = 1, 32, 2 do
      local byte = tonumber(string.sub(hex, j, j + 1), 16)
      if byte == nil then return nil end
      parts[#parts + 1] = string.char(byte)
    end
    return table.concat(parts)
  end
  local function siMd5ResultToRaw(h)
    if type(h) ~= "string" then return nil end
    if #h == 16 then return h end
    if #h == 32 then return siMd5HexToRaw(h) end
    return nil
  end
  local function siSstrProbe()
    ctx.sstrHash = "zero"
    ctx.sstrHashMode = "none"
    ctx.sstrHashReason = "probe-mismatch"
    ctx.sstrHashShapeAlgo = nil
    ctx.sstrHashShapeHex = false
    if ctx.cryptHashFn == nil then
      ctx.sstrHashReason = "no-fn"
      return
    end
    local shapes = {
      { algo = "md5", modeRaw = "md5-raw", modeHex = "md5-hex" },
      { algo = nil, modeRaw = "md5-default-raw", modeHex = "md5-default-hex" },
      { algo = "MD5", modeRaw = "md5-raw", modeHex = "md5-hex" },
    }
    for si = 1, #shapes do
      local shape = shapes[si]
      local hexForm = nil
      local shapeOk = true
      for vi = 1, #SI_MD5_VECTORS do
        local input = SI_MD5_VECTORS[vi][1]
        local expected = siMd5HexToRaw(SI_MD5_VECTORS[vi][2])
        local okH, h
        if shape.algo ~= nil then
          okH, h = pcall(ctx.cryptHashFn, input, shape.algo)
        else
          okH, h = pcall(ctx.cryptHashFn, input)
        end
        local raw = okH and siMd5ResultToRaw(h) or nil
        local isHex = type(h) == "string" and #h == 32
        if raw == nil or raw ~= expected then shapeOk = false break end
        if hexForm == nil then hexForm = isHex elseif hexForm ~= isHex then shapeOk = false break end
      end
      if shapeOk then
        ctx.sstrHash = "md5"
        ctx.sstrHashMode = hexForm and shape.modeHex or shape.modeRaw
        ctx.sstrHashReason = "ok"
        ctx.sstrHashShapeAlgo = shape.algo
        ctx.sstrHashShapeHex = hexForm == true
        return
      end
    end
  end
  local function siSstrHash(s)
    if ctx.sstrHash ~= "md5" then return string.rep("\0", 16) end
    local okH, h
    if ctx.sstrHashShapeAlgo ~= nil then
      okH, h = pcall(ctx.cryptHashFn, s, ctx.sstrHashShapeAlgo)
    else
      okH, h = pcall(ctx.cryptHashFn, s)
    end
    local raw = nil
    if okH and type(h) == "string" then
      if ctx.sstrHashShapeHex then
        if #h == 32 then raw = siMd5HexToRaw(h) end
      elseif #h == 16 then
        raw = h
      end
    end
    if raw == nil then
      ctx.sstrHashFailures = (ctx.sstrHashFailures or 0) + 1
      return string.rep("\0", 16)
    end
    return raw
  end
  -- SSTR pre-pass (binary only): dedupe exact strings; "" at index 0.
  ctx.sstrList = {}
  ctx.sstrIndex = {}
  ctx.sstrHash = "zero"
  local function sstrRegister(s)
    if ctx.sstrIndex[s] ~= nil then return ctx.sstrIndex[s] end
    local idx = #ctx.sstrList
    ctx.sstrList[idx + 1] = s
    ctx.sstrIndex[s] = idx
    return idx
  end
  do
    sstrRegister("")
    for ci = 1, #classOrder do
      local cn = classOrder[ci]
      local info = classInfo[cn]
      local merged = siMergedProps(cn)
      for pi = 1, #merged.props do
        local prop = merged.props[pi]
        if prop[2] == "1c" then
          for ri = 1, #info.refs do
            local inst = records[info.refs[ri] + 1].inst
            -- Silent pre-read (no skipped.* counting here; the PROP column
            -- pass below owns counting so failures are never double-counted).
            local readName = prop[3]
            if type(readName) ~= "string" or readName == "" then readName = prop[1] end
            local okRead, v = pcall(function() return inst[readName] end)
            if not okRead or type(v) ~= "string" then v = "" end
            sstrRegister(v)
            siSliceTick(ctx, state)
          end
        end
      end
    end
    -- Probe once (A3 §2.3): the old #sstrList > 1 gate is deleted --
    -- probe success alone decides; "" then correctly hashes to MD5("").
    local sstrProbeStartMs = osClockMs()
    siSstrProbe()
    ctx.sstrHashMs = osClockMs() - sstrProbeStartMs
  end
  if ctx.format == "xml" then
    -- UniqueId omission is binary-only (A3 §1.4): XML keeps emitting
    -- <UniqueId> zero elements; the flag is recorded as ignored once.
    if ctx.omitZeroUniqueIds and ctx.uniqueIdOmission ~= nil then ctx.uniqueIdOmission.xmlIgnored = 1 end
    siSinkEmit(ctx, '<roblox version="4">\n')
    if #ctx.sstrList > 0 then
      siSinkEmit(ctx, "<SharedStrings>\n")
      for i = 1, #ctx.sstrList do
        siSinkEmit(ctx, '<SharedString md5="RBX' .. tostring(i - 1) .. '">' .. siB64Encode(ctx.sstrList[i]) .. "</SharedString>\n")
      end
      siSinkEmit(ctx, "</SharedStrings>\n")
    end
    local xmlDefaults = {}
    local frames = {}
    for ri = #records, 1, -1 do
      if records[ri].parentRef == -1 then
        frames[#frames + 1] = { rec = records[ri], childIdx = 0, opened = false }
      end
    end
    while #frames > 0 do
      local frame = frames[#frames]
      local rec = frame.rec
      if not frame.opened then
        frame.opened = true
        siSinkEmit(ctx, '<Item class="' .. siXmlEscape(rec.className) .. '" referent="RBX' .. tostring(rec.ref) .. '">\n<Properties>\n')
        local merged = siMergedProps(rec.className)
        for pi = 1, #merged.props do
          local prop = merged.props[pi]
          local serial = prop[1]
          local typeId = prop[2]
          -- 0x22 Content emits like every other type now (A1 §3.2.7);
          -- only per-value Object degradations count (in the normalizer).
          local key = rec.className .. "\0" .. serial
          local hasDef = xmlDefaults[key] ~= nil
          local v, _okM, effType, wasValid = readColumnValue(rec.inst, rec.className, prop, xmlDefaults[key], hasDef)
          if wasValid then xmlDefaults[key] = v end
          if serial == "Source" and isScriptClass(rec.className) then
            ctx.propsWritten = ctx.propsWritten + 1
          end
          siSinkEmit(ctx, siXmlProp(ctx, serial, effType or typeId, v, rec.inst, rec.className) .. "\n")
          ctx.propsWritten = (ctx.propsWritten or 0) + 1
          siSliceTick(ctx, state)
        end
        siSinkEmit(ctx, "</Properties>\n")
      end
      if frame.childIdx < #rec.children then
        frame.childIdx = frame.childIdx + 1
        frames[#frames + 1] = { rec = rec.children[frame.childIdx], childIdx = 0, opened = false }
      else
        siSinkEmit(ctx, "</Item>\n")
        frames[#frames] = nil
        ctx.progressDone = ctx.progressDone + 1
        siSliceTick(ctx, state)
      end
    end
    siSinkEmit(ctx, "</roblox>")
  else
    local header = "<roblox!" .. string.char(0x89, 0xff, 0x0d, 0x0a, 0x1a, 0x0a)
      .. siU16LE(0) .. siU32LE(#classOrder) .. siU32LE(#records) .. string.rep("\0", 8)
    siSinkEmit(ctx, header)
    -- SSTR chunk (version 0, count, entries with 16-byte hash field).
    local sstrDataParts = { siU32LE(0), siU32LE(#ctx.sstrList) }
    local sstrEmitStartMs = osClockMs()
    for i = 1, #ctx.sstrList do
      -- Once per unique string (sstrList is deduped), probed shape only;
      -- per-string failures zero-fill that entry and count (never abort).
      local hashBytes = siSstrHash(ctx.sstrList[i])
      sstrDataParts[#sstrDataParts + 1] = hashBytes .. siStrBytes(ctx.sstrList[i])
    end
    ctx.sstrHashMs = (ctx.sstrHashMs or 0) + (osClockMs() - sstrEmitStartMs)
    siEmitChunk(ctx, "SSTR", table.concat(sstrDataParts))
    ctx.progressDone = 0
    for ci = 1, #classOrder do
      local cn = classOrder[ci]
      local info = classInfo[cn]
      local merged = siMergedProps(cn)
      local instData = siU32LE(info.id) .. siStrBytes(cn) .. siU8(info.service and 1 or 0) .. siU32LE(#info.refs) .. siEncodeReferents(info.refs)
      if info.service then instData = instData .. string.rep("\1", #info.refs) end
      siEmitChunk(ctx, "INST", instData)
      for pi = 1, #merged.props do
        local prop = merged.props[pi]
        local serial = prop[1]
        local typeId = prop[2]
        ctx.currentColumn = cn .. "." .. serial
        -- 0x22 Content emits via siEncodeColumn like every other type
        -- (A1 §3.2.6); the old whole-prop tier2Deferred skip is deleted.
        do
          local values = {}
          local captured = nil
          local hasCaptured = false
          local effType = typeId
          local isScriptSource = (serial == "Source" and isScriptClass(cn))
          if isScriptSource and ctx.bytecodeMode and ctx.format ~= "xml" then
            effType = "1d"
          end
          local nValues = 0
          local firstNilPath = nil
          for ri = 1, #info.refs do
            local rec = records[info.refs[ri] + 1]
            local v, _okM, _et, wasValid = readColumnValue(rec.inst, cn, prop, captured, hasCaptured)
            if wasValid and not hasCaptured then
              captured = v
              hasCaptured = true
            end
            if v == nil then
              -- Belt-and-braces: never append nil into the column array.
              if firstNilPath == nil then
                local okP, pth = pcall(function() return instancePath(rec.inst) end)
                firstNilPath = (okP and type(pth) == "string") and pth or instanceName(rec.inst)
              end
              v = siZeroForType(typeId)
            end
            nValues = nValues + 1
            values[nValues] = v
            if ri % 256 == 0 then siSliceTick(ctx, state) end
          end
          if nValues ~= #info.refs or #values ~= #info.refs then
            ctx.mismatch = {
              className = cn,
              property = serial,
              expectedCount = #info.refs,
              actualCount = nValues,
              instancePath = firstNilPath,
              instanceName = firstNilPath and instanceName(records[info.refs[1] + 1].inst) or nil,
            }
            siFailThrow("io", "prop_count_mismatch")
          end
          -- UniqueId omission (fidelity2 B1, A3 §1.4): binary-only,
          -- emit-time filter -- never siMergedProps (its per-class cache
          -- is shared across exports with different flags). A 0x1f PROP
          -- is dropped only when EVERY value is provably zero; any
          -- non-zero value emits the chunk exactly as today. Default OFF
          -- keeps the current all-zero write byte-identical.
          local omitThisProp = false
          if ctx.omitZeroUniqueIds and typeId == "1f" then
            omitThisProp = true
            for vi = 1, #values do
              if not siUniqueIdIsZero(values[vi]) then omitThisProp = false break end
            end
            if omitThisProp then
              local om = ctx.uniqueIdOmission
              om.propsOmitted = om.propsOmitted + 1
              om.chunksOmitted = om.chunksOmitted + 1
              om.valuesOmitted = om.valuesOmitted + #values
              om.instancesAffected = om.instancesAffected + #values
              om.bytesSaved = om.bytesSaved + 16 + 4 + 4 + #serial + 1 + 16 * #values
            end
          end
          if not omitThisProp then
          local encodeType = effType
          if isScriptSource and ctx.bytecodeMode and ctx.format ~= "xml" then encodeType = "01" end
          local prefix = siU32LE(info.id) .. siStrBytes(serial) .. siU8(tonumber(effType, 16))
          if encodeType == "01" or encodeType == "1d" then
            -- Stream string columns (script Source can be ~200MB over a
            -- whole class): header length is computable upfront, then each
            -- value emits in bounded sink slices. Building one giant
            -- column string first OOM-aborted the full-place export.
            local totalLen = #prefix
            for vi = 1, #values do totalLen = totalLen + 4 + #tostringSafe(values[vi]) end
            siEmitChunkHeader(ctx, "PROP", totalLen)
            siSinkEmit(ctx, prefix)
            for vi = 1, #values do
              siSinkEmit(ctx, siStrBytes(tostringSafe(values[vi])))
              if vi % 256 == 0 then siSliceTick(ctx, state) end
            end
          else
            local data = prefix .. siEncodeColumn(encodeType, values, ctx)
            siEmitChunk(ctx, "PROP", data)
          end
          ctx.propsWritten = ctx.propsWritten + #values
          end
          siSliceTick(ctx, state)
        end
      end
      ctx.currentColumn = nil
      ctx.progressDone = ctx.progressDone + #info.refs
      siProgress(ctx, "serialize")
    end
    -- PRNT: depth-first post-order (children before ancestors).
    local postOrder = {}
    -- Seed every root (parentRef -1): the single model root, or all place
    -- services in encounter order. Pushed reversed so pop order preserved.
    local pstack = {}
    for ri = #records, 1, -1 do
      if records[ri].parentRef == -1 then
        pstack[#pstack + 1] = { rec = records[ri], visited = false }
      end
    end
    while #pstack > 0 do
      local frame = pstack[#pstack]
      pstack[#pstack] = nil
      if frame.visited then
        postOrder[#postOrder + 1] = frame.rec
      else
        pstack[#pstack + 1] = { rec = frame.rec, visited = true }
        for i = #frame.rec.children, 1, -1 do
          pstack[#pstack + 1] = { rec = frame.rec.children[i], visited = false }
        end
      end
    end
    local childRefs, parentRefs = {}, {}
    for i = 1, #postOrder do
      childRefs[i] = postOrder[i].ref
      parentRefs[i] = postOrder[i].parentRef
    end
    local prntData = "\0" .. siU32LE(#postOrder) .. siEncodeReferents(childRefs) .. siEncodeReferents(parentRefs)
    siEmitChunk(ctx, "PRNT", prntData)
    siEmitChunk(ctx, "END", "</roblox>")
  end
  siSinkFlush(ctx)
  ctx.progressPhase = "done"
  siProgress(ctx, "done")
  if ctx.transport == "fs" and ctx.artifactPath ~= nil then
    local savedMsg = "[roblox-mcp] saveinstance saved: " .. ctx.artifactPath
      .. " (" .. tostring(ctx.bytesFlushed or ctx.bytesEmitted or 0) .. " bytes, "
      .. tostring(#records) .. " instances)"
    pcall(function() appendConsole("info", savedMsg) end)
    -- _origPrint (not print): the print override itself appends to the
    -- ring, so print() here would emit the saved line twice in console.
    pcall(_origPrint, savedMsg)
  end
  local complete = true
  if (ctx.skipped.tier2Deferred.terrainVoxel or 0) > 0 or (ctx.skipped.tier2Deferred.terrainExpanded or 0) > 0 or (ctx.skipped.tier2Deferred.materialColors or 0) > 0 or (ctx.skipped.tier2Deferred.unionMesh or 0) > 0 or (ctx.skipped.tier2Deferred.content or 0) > 0 then
    complete = false
  end
  if ctx.skipped.attributes > 0 then complete = false end
  -- Envelope finalization (A3 §1.5/§1.6): duration histogram percentiles
  -- computed once at envelope build (nearest-rank over finished-race
  -- samples; timed-out races are censoredTimeouts, excluded), and the
  -- orphanSkipped/budgetSkipped mirrors derived from timeoutsByReason
  -- (single source of truth, no drift).
  do
    local samples = ctx.decompileDurationsMs or {}
    table.sort(samples)
    local buckets = { le25 = 0, le100 = 0, le250 = 0, le500 = 0, le1000 = 0, le3000 = 0, gt3000 = 0 }
    for si = 1, #samples do
      local v = samples[si]
      if v <= 25 then buckets.le25 = buckets.le25 + 1
      elseif v <= 100 then buckets.le100 = buckets.le100 + 1
      elseif v <= 250 then buckets.le250 = buckets.le250 + 1
      elseif v <= 500 then buckets.le500 = buckets.le500 + 1
      elseif v <= 1000 then buckets.le1000 = buckets.le1000 + 1
      elseif v <= 3000 then buckets.le3000 = buckets.le3000 + 1
      else buckets.gt3000 = buckets.gt3000 + 1 end
    end
    local hist = { count = #samples, censoredTimeouts = ctx.decompileCensoredTimeouts or 0, buckets = buckets }
    if #samples > 0 then
      local function pct(p)
        local idx = math.ceil(p / 100 * #samples)
        if idx < 1 then idx = 1 end
        if idx > #samples then idx = #samples end
        return samples[idx]
      end
      hist.p50Ms = pct(50)
      hist.p95Ms = pct(95)
      hist.p99Ms = pct(99)
    end
    ctx.scripts.decompileDurationHistogram = hist
    local tbr = ctx.scripts.timeoutsByReason or {}
    ctx.scripts.orphanSkipped = tbr.orphan_gate or 0
    ctx.scripts.budgetSkipped = (tbr.alloc_exceeded or 0) + (tbr.budget_exhausted or 0)
  end
  local result = {
    ok = true,
    exportId = ctx.exportId,
    engine = "builtin",
    transport = ctx.transport,
    format = ctx.format,
    compression = (ctx.format ~= "xml") and "none" or nil,
    complete = complete,
    artifactPath = ctx.artifactPath,
    artifactName = ctx.artifactName,
    bytesWritten = ctx.bytesFlushed or ctx.bytesEmitted,
    sizeBytes = ctx.bytesEmitted,
    sha256 = nil,
    sstrHash = ctx.sstrHash,
    sstrHashMode = ctx.sstrHashMode or "none",
    sstrHashReason = ctx.sstrHashReason or "no-fn",
    sstrHashFailures = ctx.sstrHashFailures or 0,
    sstrHashMs = ctx.sstrHashMs or 0,
    cryptHashResolved = ctx.cryptHashFn ~= nil,
    uniqueIdOmission = ctx.uniqueIdOmission,
    instancesEnumerated = #records,
    instancesWritten = #records,
    classes = #classOrder,
    capsEffective = {
      maxInstances = ctx.maxInstances,
      maxBytes = ctx.maxBytes,
      timeBudgetMs = ctx.timeBudgetMs,
      timeBudgetRequestedMs = ctx.timeBudgetRequestedMs or ctx.timeBudgetMs,
    },
    props = { written = ctx.propsWritten or 0, discoveredExtra = 0 },
    attrsEncoded = ctx.attrsEncoded or 0,
    scripts = ctx.scripts,
    skipped = ctx.skipped,
    elapsedMs = math.floor(osClockMs() - ctx.startMs),
    attempts = ctx.attempts,
  }
  ctx.attempts[#ctx.attempts + 1] = { engine = "builtin", outcome = "ok" }
  ctx.finalResult = result
  return result
end

-- Legacy host schema passthrough: the pre-PR running host forwards caller
-- args under payload.options. Merge those fields under the top-level
-- design fields so nested options (root/format/engine/caps/scripts) work
-- with either host schema. Top-level fields always win when present.
local function siEffectivePayload(payload)
  local p = payloadTable(payload)
  local opts = p.options
  if type(opts) ~= "table" then return p end
  local keys = { "root", "format", "engine", "maxInstances", "maxBytes", "timeBudgetMs", "chunkBytes", "scripts", "artifactRelHint", "exportId", "noscripts", "omitZeroUniqueIds" }
  local merged = {}
  for k, v in pairs(p) do merged[k] = v end
  for i = 1, #keys do
    local k = keys[i]
    if merged[k] == nil and opts[k] ~= nil then merged[k] = opts[k] end
  end
  return merged
end

local function siNewCtx(payload, transport)
  local p = payloadTable(payload)
  local scriptsOpt = p.scripts
  if type(scriptsOpt) ~= "table" then scriptsOpt = {} end
  local ctx = {}
  ctx.exportId = siSanitizeId(p.exportId or p.chunkCursor, nil) or siNewExportId()
  if type(p.exportId) ~= "string" and type(p.chunkCursor) ~= "string" then
    ctx.exportId = siNewExportId()
  end
  ctx.format = p.format or "binary"
  ctx.engine = p.engine or "auto"
  ctx.transport = transport
  ctx.maxInstances = siClampInt(p.maxInstances, SI_DEFAULT_MAX_INSTANCES, SI_HARD_MAX_INSTANCES)
  ctx.maxBytes = siClampInt(p.maxBytes, SI_DEFAULT_MAX_BYTES, SI_HARD_MAX_BYTES)
  ctx.timeBudgetMs = siClampInt(p.timeBudgetMs, SI_DEFAULT_TIME_BUDGET_MS, SI_HARD_TIME_BUDGET_MS)
  ctx.timeBudgetRequestedMs = ctx.timeBudgetMs
  -- Auto sentinel (A3 §1.8): an omitted budget or exactly the 600000
  -- default rescales after enumeration; any other explicit value is a
  -- hard ceiling honored verbatim (pass e.g. 599999 to pin ~600s).
  ctx.budgetAuto = (p.timeBudgetMs == nil) or (math.floor(tonumber(p.timeBudgetMs) or 0) == SI_DEFAULT_TIME_BUDGET_MS)
  ctx.drainBudgetRemainingMs = math.min(120000, math.floor(0.2 * ctx.timeBudgetMs))
  ctx.chunkBytes = siClampInt(p.chunkBytes, SI_DEFAULT_CHUNK_BYTES, SI_HARD_CHUNK_BYTES)
  ctx.chunkTarget = math.min(siClampInt(p.chunkBytes, SI_DEFAULT_CHUNK_BYTES, SI_HARD_CHUNK_BYTES), SI_JOB_CHUNK_MAX)
  if transport == "job-chunks" then
    ctx.chunkTarget = siClampInt(p.chunkBytes, SI_JOB_CHUNK_MAX, SI_JOB_CHUNK_MAX)
  end
  ctx.perScriptTimeoutMs = math.floor(tonumber(scriptsOpt.perScriptTimeoutMs) or SI_DEFAULT_SCRIPT_TIMEOUT_MS)
  if ctx.perScriptTimeoutMs < 0 then ctx.perScriptTimeoutMs = 0 end
  if ctx.perScriptTimeoutMs > 30000 then ctx.perScriptTimeoutMs = 30000 end
  ctx.noscripts = scriptsOpt.mode == "noscripts" or p.noscripts == true
  -- UniqueId omission (fidelity2 B1, A3 §1.4): binary-only, default OFF
  -- (OFF = current all-zero 0x1f write, byte-identical). The flag is read
  -- into ctx only; siMergedProps/cache never see it (no cache poisoning
  -- across exports -- the emit-time filter in siRunBuiltin owns it).
  ctx.omitZeroUniqueIds = p.omitZeroUniqueIds == true
  ctx.uniqueIdOmission = { enabled = ctx.omitZeroUniqueIds, propsOmitted = 0, valuesOmitted = 0, chunksOmitted = 0, instancesAffected = 0, bytesSaved = 0, xmlIgnored = 0 }
  ctx.saveBytecode = scriptsOpt.saveBytecodeIfNoDecompile == true
  ctx.startMs = osClockMs()
  ctx.bytesEmitted = 0
  ctx.bytesFlushed = 0
  ctx.sinkParts = {}
  ctx.sinkBytes = 0
  ctx.firstWrite = true
  ctx.propsWritten = 0
  ctx.progressDone = 0
  ctx.progressSent = 0
  ctx.scripts = { total = 0, decompiled = 0, placeholders = {}, bytecodeStored = 0, serverAbsent = 0, dedupHits = 0, templateHits = 0, uniquesSeen = 0,
    attempted = 0, attemptsTotal = 0, attemptsByRung = { 0, 0, 0 }, successesByRung = { 0, 0, 0 },
    timeoutsByReason = { alloc_exceeded = 0, budget_exhausted = 0, race = 0, orphan_gate = 0 },
    orphanSkipped = 0, budgetSkipped = 0,
    drainWaits = 0, drainWaitMsTotal = 0, drainWaitMsMax = 0, drainBudgetExhaustedEpisodes = 0, orphanGateEpisodes = 0,
    orphanPeakKey = 0, orphanPeakDecompile = 0,
    keyRaceTimeouts = 0, keySkippedOrphanGate = 0, templateSkippedDemoted = 0, templateSkippedOrphanGate = 0,
    negativeHits = 0, negativeStores = 0, negativeSkippedNoKey = 0,
    bytecodeRetryAttempts = 0, bytecodeRetrySuccess = 0, bytecodeRetryUnsupported = 0,
    bytecodeCaptured = 0, bytecodeBytes = 0, bytecodeInstances = 0, bytecodeDedupeHits = 0, bytecodeEncodeMs = 0,
    bytecodeFetchTimeouts = 0, bytecodeEncodeFailures = 0, bytecodeSkippedOrphanGate = 0,
    bytecodeCaptureUnavailable = 0, bytecodeSkippedBudget = 0,
    budgetRescaled = false }
  ctx.scriptDedupe = {}
  ctx.scriptDedupeBytes = 0
  ctx.scriptDedupeOrder = {}
  ctx.scriptDedupeHead = 1
  ctx.scriptTemplateMeta = {}
  ctx.scriptTemplateUnsafe = {}
  -- Separate orphan pools (A3 §1.2: key/fetch vs decompile, cap 4 each),
  -- negative cache, attempted-keys set, template seen counts, bounded
  -- b64 cache, duration samples, drain episode state -- all on ctx
  -- (table-bundled; no new top-level locals toward the 200 cap).
  ctx.scriptOrphansKey = {}
  ctx.scriptOrphansDecompile = {}
  ctx.scriptNegative = {}
  ctx.scriptNegativeOrder = {}
  ctx.scriptNegativeHead = 1
  ctx.scriptNegativeBcBytes = 0
  ctx.scriptAttemptedKeys = {}
  ctx.scriptTemplateSeen = {}
  ctx.bcB64Cache = {}
  ctx.bcB64Order = {}
  ctx.bcB64Head = 1
  ctx.decompileDurationsMs = {}
  ctx.decompileCensoredTimeouts = 0
  ctx.orphanEpisodeSinceMs = {}
  ctx.drainBudgetCounted = {}
  ctx.bcRetryUnsupported = false
  ctx.bytecodeFnWorks = false
  ctx.expectedScripts = 0
  ctx.attrsEncoded = 0
  ctx.skipped = {
    -- tier2Deferred.content counts per-VALUE Object degradations now
    -- (A1 §4, was whole-prop); terrainExpanded/materialColors are the
    -- A3 honest counters (classic grids passthrough, expanded blocked).
    tier2Deferred = { content = 0, terrainVoxel = 0, terrainExpanded = 0, materialColors = 0, unionMesh = 0 },
    attributes = 0,
    attributesDetail = { readFailed = 0, unsupported = {}, invalidName = 0, capped = { count = 0, stringBytes = 0, keypoints = 0 } },
    propReadFailed = 0,
    typeMismatch = 0,
    hiddenReadFailed = 0,
    unknownClass = 0,
    vanished = 0,
  }
  ctx.attempts = {}
  ctx.decompileFn = resolveName("decompile")
  if not isFunctionValue(ctx.decompileFn) then ctx.decompileFn = nil end
  ctx.bytecodeFn = resolveName("getscriptbytecode")
  if not isFunctionValue(ctx.bytecodeFn) then ctx.bytecodeFn = nil end
  -- getscriptbytecode presence != callable: ctx.bytecodeFnWorks (init
  -- above) flips true only on a raced pcall returning a string with
  -- length > 0 (probe-once proof, see captureBcOnce in siCaptureScript).
  ctx.scriptHashFn = resolveName("getscripthash")
  if not isFunctionValue(ctx.scriptHashFn) then ctx.scriptHashFn = nil end
  ctx.bytecodeMode = ctx.saveBytecode and ctx.decompileFn == nil and ctx.bytecodeFn ~= nil
  ctx.hiddenFn = round2OptionalFn("gethiddenproperty")
  ctx.writeFn = resolveName("writefile")
  if not isFunctionValue(ctx.writeFn) then ctx.writeFn = nil end
  ctx.appendFn = resolveName("appendfile")
  if not isFunctionValue(ctx.appendFn) then ctx.appendFn = nil end
  ctx.makeFolderFn = resolveName("makefolder")
  if not isFunctionValue(ctx.makeFolderFn) then ctx.makeFolderFn = nil end
  ctx.cryptHashFn = resolveName("crypt.hash")
  if not isFunctionValue(ctx.cryptHashFn) then ctx.cryptHashFn = nil end
  -- crypt.hash usability probe (template verify): proven only if a known
  -- input yields a 32-hex or 16-byte result via either arg shape.
  ctx.cryptHashWorks = false
  if ctx.cryptHashFn ~= nil then
    local okP1, h1 = pcall(ctx.cryptHashFn, "roblox-mcp", "md5")
    if okP1 and type(h1) == "string" and (#h1 == 32 or #h1 == 16) then
      ctx.cryptHashWorks = true
    else
      local okP2, h2 = pcall(ctx.cryptHashFn, "roblox-mcp")
      if okP2 and type(h2) == "string" and (#h2 == 32 or #h2 == 16) then
        ctx.cryptHashWorks = true
      end
    end
  end
  -- base64 encoder for embedded bytecode placeholders (A2 §4): scan-gated
  -- native crypt.base64encode else base64encode, proven probe-once on
  -- known vectors ("hi"->"aGk=", "f"->"Zg==", ""->"") with standard-
  -- alphabet validation (presence != correct-standard-alphabet). Fallback:
  -- pure-Luau chunked encoder closure (48KiB slices, multiple of 3, so
  -- only the last slice pads) with yieldSlice + deadline abort -> nil,
  -- which the embed path counts as bytecodeEncodeFailures. Stored on ctx
  -- (ctx.bcB64Fn) -- no new top-level local.
  ctx.bcB64NativeFn = resolveName("crypt.base64encode")
  if not isFunctionValue(ctx.bcB64NativeFn) then ctx.bcB64NativeFn = resolveName("base64encode") end
  if not isFunctionValue(ctx.bcB64NativeFn) then ctx.bcB64NativeFn = nil end
  ctx.bcB64Works = false
  if ctx.bcB64NativeFn ~= nil then
    local function bcB64ProbeOk(input, expected)
      local okP, out = pcall(ctx.bcB64NativeFn, input)
      if not okP or type(out) ~= "string" or out ~= expected then return false end
      if string.match(out, "^[A-Za-z0-9+/=]*$") == nil then return false end
      return true
    end
    if bcB64ProbeOk("hi", "aGk=") and bcB64ProbeOk("f", "Zg==") and bcB64ProbeOk("", "") then
      ctx.bcB64Works = true
    end
  end
  if ctx.bcB64Works then
    ctx.bcB64Fn = ctx.bcB64NativeFn
  else
    ctx.bcB64Fn = function(data)
      local deadlineMs = math.min(osClockMs() + 5000, (ctx.startMs or osClockMs()) + (ctx.timeBudgetMs or 0) - 250)
      local parts = {}
      local n = #data
      local bi = 1
      while bi <= n do
        if osClockMs() > deadlineMs then return nil end
        local chunkEnd = math.min(n, bi + 49151)
        parts[#parts + 1] = siB64Encode(string.sub(data, bi, chunkEnd))
        bi = chunkEnd + 1
        if ctx.yieldSlice ~= nil then ctx.yieldSlice() end
      end
      return table.concat(parts)
    end
  end
  -- SSTR MD5 probe counters (fidelity2 B1, A3 §2.3): defaults recorded
  -- even when crypt.hash is unresolved; siSstrProbe overwrites on run.
  ctx.cryptHashResolved = ctx.cryptHashFn ~= nil
  ctx.sstrHashMode = "none"
  ctx.sstrHashReason = ctx.cryptHashResolved and "probe-mismatch" or "no-fn"
  ctx.sstrHashFailures = 0
  ctx.sstrHashMs = 0
  ctx.yieldSlice = siMakeYieldSlice(ctx)
  ctx.artifactRelHint = p.artifactRelHint
  return ctx
end

local function siResolveRoot(ctx, payload)
  local p = payloadTable(payload)
  local rootArg = p.root
  if rootArg == nil or rootArg == "" or rootArg == "game" then
    if GAME == nil then return nil end
    ctx.rootInst = GAME
    ctx.isPlace = true
    return true
  end
  if isInstanceValue(rootArg) then
    ctx.rootInst = rootArg
    ctx.isPlace = rootArg == GAME
    return true
  end
  if type(rootArg) ~= "string" then return nil end
  local ok, inst = pcall(resolveInstancePath, rootArg)
  if not ok or not isInstanceValue(inst) then return nil end
  ctx.rootInst = inst
  ctx.isPlace = inst == GAME
  return true
end

local function siRunExecutor(ctx, attempts)
  local saveFn = resolveName("saveinstance")
  if not isFunctionValue(saveFn) then
    attempts[#attempts + 1] = { engine = "executor", outcome = "unavailable", detail = "saveinstance not scan-proven" }
    return nil
  end
  local okExec, res = pcall(saveFn)
  if not okExec then
    attempts[#attempts + 1] = { engine = "executor", outcome = "failed", detail = truncateString(tostringSafe(res), 200) }
    return siFailureResult(ctx, "io", "executor_failed", attempts)
  end
  attempts[#attempts + 1] = { engine = "executor", outcome = "ok" }
  local out = {
    ok = true,
    exportId = ctx.exportId,
    engine = "executor",
    transport = "executor-fs",
    format = ctx.format,
    correlation = "mtime-window",
    startedAtMs = math.floor(ctx.startMs),
    complete = true,
    attempts = attempts,
    resultType = typeofSafe(res),
  }
  if type(res) == "string" or type(res) == "number" or type(res) == "boolean" then
    out.result = res
  end
  return out
end

local function siValidateCommon(payload)
  local p = payloadTable(payload)
  local engine = p.engine or "auto"
  if engine ~= "auto" and engine ~= "builtin" and engine ~= "executor" then
    return nil, "bad_engine"
  end
  local format = p.format or "binary"
  if format ~= "binary" and format ~= "xml" then
    return nil, "bad_format"
  end
  if p.root ~= nil and type(p.root) ~= "string" and not isInstanceValue(p.root) then
    return nil, "bad_root"
  end
  return true, nil
end

HANDLERS.saveinstance_export = function(payload)
  payload = siEffectivePayload(payload)
  local okValid, badReason = siValidateCommon(payload)
  if not okValid then
    return { ok = false, code = "invalid_argument", reason = badReason, attempts = {} }
  end
  local engine = payload.engine or "auto"
  local ctx = siNewCtx(payload, "fs")
  if siResolveRoot(ctx, payload) == nil then
    return { ok = false, code = "invalid_argument", reason = "bad_root", exportId = ctx.exportId, attempts = {} }
  end
  if siActiveExport ~= nil then
    return { ok = false, code = "invalid_argument", reason = "export_in_progress", exportId = ctx.exportId, attempts = {} }
  end
  siActiveExport = ctx.exportId
  local attempts = ctx.attempts
  local function finish(result)
    siActiveExport = nil
    return result
  end
  if engine == "executor" then
    return finish(siRunExecutor(ctx, attempts) or siFailureResult(ctx, "io", "serializer_unavailable", attempts))
  end
  local fsProven = ctx.writeFn ~= nil and ctx.appendFn ~= nil
  if siBuffer == nil or not fsProven then
    local detail = siBuffer == nil and "no buffer library" or "writefile/appendfile not scan-proven"
    attempts[#attempts + 1] = { engine = "builtin", outcome = "unavailable", detail = detail }
    if engine == "auto" then
      return finish(siRunExecutor(ctx, attempts) or siFailureResult(ctx, "io", "serializer_unavailable", attempts))
    end
    return finish(siFailureResult(ctx, "io", "serializer_unavailable", attempts))
  end
  local okRun, runResult = pcall(siRunBuiltin, ctx)
  if okRun then
    return finish(runResult)
  end
  local code, reason = siParseFail(runResult)
  if code == "invalid_argument" then
    return finish(siFailureResult(ctx, code, reason, {}))
  end
  attempts[#attempts + 1] = { engine = "builtin", outcome = "failed", detail = reason }
  if code == "io" and reason == "serializer_unavailable" and engine == "auto" and (ctx.bytesFlushed or 0) == 0 then
    return finish(siRunExecutor(ctx, attempts) or siFailureResult(ctx, "io", "serializer_unavailable", attempts))
  end
  ctx.progressPhase = ctx.progressPhase or "failed"
  siProgress(ctx, "failed")
  return finish(siFailureResult(ctx, code, reason, attempts))
end

HANDLERS.saveinstance_export_chunk = function(payload)
  payload = siEffectivePayload(payload)
  local okValid, badReason = siValidateCommon(payload)
  if not okValid then
    return { ok = false, code = "invalid_argument", reason = badReason, attempts = {} }
  end
  local engine = payload.engine or "auto"
  if engine == "executor" then
    return { ok = false, code = "invalid_argument", reason = "bad_engine", attempts = {} }
  end
  local exportId = siSanitizeId(payload.exportId or payload.chunkCursor, nil)
  if exportId == nil then exportId = siNewExportId() end
  local session = siChunkSessions[exportId]
  if session == nil then
    if siActiveExport ~= nil then
      return { ok = false, code = "invalid_argument", reason = "export_in_progress", exportId = exportId, attempts = {} }
    end
    local ctx = siNewCtx(payload, "job-chunks")
    ctx.exportId = exportId
    if siBuffer == nil then
      ctx.attempts[#ctx.attempts + 1] = { engine = "builtin", outcome = "unavailable", detail = "no buffer library" }
      return siFailureResult(ctx, "io", "serializer_unavailable", ctx.attempts)
    end
    if siResolveRoot(ctx, payload) == nil then
      return { ok = false, code = "invalid_argument", reason = "bad_root", exportId = exportId, attempts = {} }
    end
    if type(payload.exportId) ~= "string" and type(payload.chunkCursor) ~= "string" then
      payload = payloadTable(payload)
      payload.exportId = exportId
    end
    ctx.yieldSlice = siMakeYieldSlice(ctx)
    local co = coroutine.create(function()
      local okB, errB = pcall(siRunBuiltin, ctx)
      if not okB then ctx.errText = tostringSafe(errB) end
    end)
    session = { ctx = ctx, co = co, done = false }
    siChunkSessions[exportId] = session
    siActiveExport = exportId
  end
  local ctx = session.ctx
  local target = ctx.chunkTarget
  local parts = {}
  local total = 0
  local guard = 0
  while total < target and not session.done do
    guard = guard + 1
    if guard > 1000000 then break end
    local okResume, yielded = coroutine.resume(session.co)
    if not okResume then
      siChunkSessions[exportId] = nil
      if siActiveExport == exportId then siActiveExport = nil end
      local code, reason = siParseFail(yielded)
      ctx.attempts[#ctx.attempts + 1] = { engine = "builtin", outcome = "failed", detail = reason }
      return siFailureResult(ctx, code, reason, ctx.attempts)
    end
    if coroutine.status(session.co) == "dead" then
      session.done = true
      break
    end
    if type(yielded) == "string" and yielded ~= "" then
      parts[#parts + 1] = yielded
      total = total + #yielded
    else
      waitSeconds(0)
    end
  end
  local dataStr = table.concat(parts)
  local isDone = session.done == true
  local out = {
    ok = true,
    exportId = exportId,
    chunkCursor = exportId,
    transport = "job-chunks",
    format = ctx.format,
    compression = (ctx.format ~= "xml") and "none" or nil,
    dataB64 = siB64Encode(dataStr),
    bytes = #dataStr,
    done = isDone,
    progress = {
      phase = ctx.progressPhase or "serialize",
      instancesDone = ctx.progressDone or 0,
      instancesTotal = (ctx.records ~= nil) and #ctx.records or nil,
      bytesWritten = ctx.bytesEmitted or 0,
      elapsedMs = math.floor(osClockMs() - ctx.startMs),
    },
  }
  if ctx.errText ~= nil then
    siChunkSessions[exportId] = nil
    if siActiveExport == exportId then siActiveExport = nil end
    local code, reason = siParseFail(ctx.errText)
    ctx.attempts[#ctx.attempts + 1] = { engine = "builtin", outcome = "failed", detail = reason }
    local fail = siFailureResult(ctx, code, reason, ctx.attempts)
    fail.dataB64 = out.dataB64
    fail.bytes = out.bytes
    return fail
  end
  if isDone then
    out.result = ctx.finalResult
    siChunkSessions[exportId] = nil
    if siActiveExport == exportId then siActiveExport = nil end
  end
  return out
end
end)()
----------------------------------------------------------------------
-- telemetry: {fps, pingMs, memoryKb}. Each value is probed from several known
-- sources under pcall; unavailable values are left nil (honest null) with
-- sources.<field> = "unavailable" and the source used recorded otherwise.
----------------------------------------------------------------------

HANDLERS.telemetry = function(payload)
  payload = payloadTable(payload)
  local out = {
    fps = nil,
    pingMs = nil,
    memoryKb = nil,
    sources = { fps = "unavailable", pingMs = "unavailable", memoryKb = "unavailable" },
    sampledAt = osDateISO(),
  }

  -- FPS: executor getfps() -> Stats.Render.FramesPerSecond / AverageFrameTime
  -- -> Stats.Workspace.FramesPerSecond -> Workspace:GetRealPhysicsFPS().
  local fps = nil
  local fpsSrc = nil
  local getfpsFn = resolveName("getfps")
  if isFunctionValue(getfpsFn) then
    local okF, v = pcall(getfpsFn)
    if okF and type(v) == "number" and v == v then
      fps = v
      fpsSrc = "getfps"
    end
  end
  if fps == nil then
    local stats = getService("Stats")
    if stats ~= nil then
      local okRender, render = pcall(function() return stats.Render end)
      if okRender and render ~= nil then
        local okFps, rfps = pcall(function() return render.FramesPerSecond end)
        if okFps and type(rfps) == "number" and rfps > 0 then
          fps = rfps
          fpsSrc = "Stats.Render.FramesPerSecond"
        end
        if fps == nil then
          local okFrame, ft = pcall(function() return render.AverageFrameTime end)
          if okFrame and type(ft) == "number" and ft > 0 then
            fps = 1000 / ft
            fpsSrc = "Stats.Render.AverageFrameTime"
          end
        end
      end
      if fps == nil then
        local okWsStats, wsStats = pcall(function() return stats.Workspace end)
        if okWsStats and wsStats ~= nil then
          local okWfps, wfps = pcall(function() return wsStats.FramesPerSecond end)
          if okWfps and type(wfps) == "number" and wfps > 0 then
            fps = wfps
            fpsSrc = "Stats.Workspace.FramesPerSecond"
          end
        end
      end
    end
  end
  if fps == nil and GAME ~= nil then
    local ws = getService("Workspace")
    if ws ~= nil then
      local okPhys, pfps = pcall(function() return ws:GetRealPhysicsFPS() end)
      if okPhys and type(pfps) == "number" and pfps > 0 then
        fps = pfps
        fpsSrc = "Workspace:GetRealPhysicsFPS"
      end
    end
  end
  if fps ~= nil then
    out.fps = math.floor(fps * 100 + 0.5) / 100
    out.sources.fps = fpsSrc
  end

  -- Ping: executor getping() (ms), else LocalPlayer:GetNetworkPing() * 1000.
  local pingMs = nil
  local pingSrc = nil
  local getpingFn = resolveName("getping")
  if isFunctionValue(getpingFn) then
    local okPing, v = pcall(getpingFn)
    if okPing and type(v) == "number" and v == v then
      pingMs = v
      pingSrc = "getping"
    end
  end
  if pingMs == nil then
    local players = getService("Players")
    if players ~= nil then
      local okLp, lp = pcall(function() return players.LocalPlayer end)
      if okLp and lp ~= nil then
        local okNet, p = pcall(function() return lp:GetNetworkPing() end)
        if okNet and type(p) == "number" and p == p then
          pingMs = p * 1000
          pingSrc = "LocalPlayer:GetNetworkPing"
        end
      end
    end
  end
  if pingMs ~= nil then
    out.pingMs = math.floor(pingMs * 100 + 0.5) / 100
    out.sources.pingMs = pingSrc
  end

  -- Memory (KB): executor getmemoryusage() (MB per Vitrum/Volt docs) * 1024
  -- first, else Stats:GetTotalMemoryUsageMb() * 1024 (real process memory),
  -- else gcinfo() (KB, Lua heap only - NOT process memory). Order is honest:
  -- process-wide sources win; gcinfo is last and stays labeled "gcinfo" so
  -- consumers can discount it. The source is always reported in
  -- sources.memoryKb so the unit chain is clear.
  local memoryKb = nil
  local memSrc = nil
  local getMemFn = resolveName("getmemoryusage")
  if isFunctionValue(getMemFn) then
    local okMemU, mb = pcall(getMemFn)
    if okMemU and type(mb) == "number" and mb == mb and mb >= 0 then
      memoryKb = mb * 1024
      memSrc = "getmemoryusage"
    end
  end
  if memoryKb == nil then
    local stats = getService("Stats")
    if stats ~= nil then
      local okMb, mb = pcall(function() return stats:GetTotalMemoryUsageMb() end)
      if okMb and type(mb) == "number" and mb == mb and mb >= 0 then
        memoryKb = mb * 1024
        memSrc = "Stats:GetTotalMemoryUsageMb"
      end
    end
  end
  if memoryKb == nil then
    local okReadGc, gcinfoFn = pcall(function() return gcinfo end)
    if not (okReadGc and isFunctionValue(gcinfoFn)) then
      gcinfoFn = resolveName("gcinfo")
    end
    if isFunctionValue(gcinfoFn) then
      local okMem, kb = pcall(gcinfoFn)
      if okMem and type(kb) == "number" and kb == kb and kb >= 0 then
        memoryKb = kb
        memSrc = "gcinfo"
      end
    end
  end
  if memoryKb ~= nil then
    out.memoryKb = math.floor(memoryKb * 100 + 0.5) / 100
    out.sources.memoryKb = memSrc
  end

  return out
end

----------------------------------------------------------------------
-- Instance mutation: instance_set_properties / instance_create /
-- instance_destroy. Per-key pcall writes with per-key ok/error results and
-- caps; the loader records NO undo (the host bridge undo ledger does).
----------------------------------------------------------------------

-- Instance property writes accept the narrow Cell C subset below (tools.ts
-- normalizeInstancePropertyValues validates the same list before dispatch) and
-- delegate the actual rebuild to deserializeValue, so tagged values share one
-- implementation with remote_fire and Drawing props.
local INSTANCE_PROPERTY_TAGS = {
  Vector3 = true, Vector2 = true, Color3 = true, UDim2 = true, UDim = true,
}

local function decodePropertyValue(v)
  if type(v) ~= "table" then return v end
  local tag = v.__type
  if type(tag) ~= "string" or not INSTANCE_PROPERTY_TAGS[tag] then return v end
  local ok, out = pcall(deserializeValue, v, 0)
  if ok then return out end
  return v
end

HANDLERS.instance_set_properties = function(payload)
  payload = payloadTable(payload)
  if GAME == nil then
    error("missing capability: game (DataModel global not available)", 0)
  end
  local inst = explorerResolveTarget(payload)
  local props = payload.properties
  if type(props) ~= "table" then
    error("missing payload field: properties (table expected)", 0)
  end
  if inst == GAME then
    error("refusing to mutate the DataModel root (game): target a specific instance", 0)
  end
  local results = {}
  local properties = {}
  local before = {}
  local written, failed, processed, totalProps = 0, 0, 0, 0
  for _k in pairs(props) do totalProps = totalProps + 1 end
  local truncated = false
  for key, rawValue in pairs(props) do
    if processed >= MUTATION_MAX_PROPERTIES then
      truncated = true
      break
    end
    processed = processed + 1
    local propName = tostringSafe(key)
    -- BEFORE value: pcall-read the current property BEFORE writing it, so
    -- the host undo ledger can restore it. Read index < write index always:
    -- the read + serialize happen above the write pcall below.
    local beforeValue = nil
    local okRead, cur = pcall(function() return inst[propName] end)
    if okRead and cur ~= nil then
      local okSer, ser = pcall(serializeValue, cur, 1, {})
      if okSer then beforeValue = ser end
    end
    if beforeValue ~= nil then before[propName] = beforeValue end
    local value = decodePropertyValue(rawValue)
    local okSet, setErr = pcall(function() inst[propName] = value end)
    local afterValue = nil
    local okAfter, curAfter = pcall(function() return inst[propName] end)
    if okAfter and curAfter ~= nil then
      local okSerAfter, serAfter = pcall(serializeValue, curAfter, 1, {})
      if okSerAfter then afterValue = serAfter end
    end
    if okSet then
      written = written + 1
      results[propName] = { ok = true }
      properties[propName] = { ok = true, value = afterValue, before = beforeValue }
    else
      failed = failed + 1
      results[propName] = { ok = false, error = truncateString(tostringSafe(setErr), 200) }
      properties[propName] = {
        ok = false,
        error = truncateString(tostringSafe(setErr), 200),
        value = afterValue,
        before = beforeValue,
      }
    end
  end
  return {
    path = instancePath(inst),
    results = results,
    properties = properties,
    before = before,
    written = written,
    failed = failed,
    processed = processed,
    totalProperties = totalProps,
    truncated = truncated,
    maxProperties = MUTATION_MAX_PROPERTIES,
    undo = "before-values captured here (before / properties[k].before); the host bridge undo ledger records them",
  }
end

HANDLERS.instance_create = function(payload)
  payload = payloadTable(payload)
  if GAME == nil then
    error("missing capability: game (DataModel global not available)", 0)
  end
  local className = payload.className
  if type(className) ~= "string" or trimString(className) == "" then
    error("missing payload field: className (non-empty string expected)", 0)
  end
  className = trimString(className)
  if #className > 100 then
    error("className too long (max 100 chars)", 0)
  end
  if className == "DataModel" then
    error("refusing to create a DataModel instance", 0)
  end
  local parentPath = payload.parentPath
  if parentPath == nil then parentPath = payload.parent end
  if type(parentPath) ~= "string" or trimString(parentPath) == "" then
    error("missing payload field: parentPath (non-empty string expected)", 0)
  end
  parentPath = trimString(parentPath)
  local parent = resolveInstancePath(parentPath)
  if not isInstanceValue(parent) then
    error("parentPath did not resolve to an Instance: " .. parentPath, 0)
  end
  local InstanceCtor = resolveName("Instance")
  if type(InstanceCtor) ~= "table" or not isFunctionValue(safeIndex(InstanceCtor, "new")) then
    local okAmb, amb = pcall(function() return Instance end)
    if okAmb and type(amb) == "table" then InstanceCtor = amb end
  end
  if type(InstanceCtor) ~= "table" or not isFunctionValue(safeIndex(InstanceCtor, "new")) then
    error("missing capability: Instance.new", 0)
  end
  local okNew, inst = pcall(function() return InstanceCtor.new(className) end)
  if not okNew then
    error("Instance.new(" .. className .. ") failed: " .. tostringSafe(inst), 0)
  end
  if inst == nil then
    error("Instance.new(" .. className .. ") returned nil", 0)
  end
  if payload.name ~= nil then
    local nameVal = payload.name
    if type(nameVal) ~= "string" and type(nameVal) ~= "number" then
      pcall(function() inst:Destroy() end)
      error("payload field name must be a string", 0)
    end
    local okName, nameErr = pcall(function() inst.Name = tostring(nameVal) end)
    if not okName then
      pcall(function() inst:Destroy() end)
      error("failed to set instance name: " .. tostringSafe(nameErr), 0)
    end
  end
  local results = {}
  local written, failed, processed = 0, 0, 0
  local truncated = false
  if type(payload.properties) == "table" then
    for key, rawValue in pairs(payload.properties) do
      if processed >= MUTATION_MAX_PROPERTIES then
        truncated = true
        break
      end
      processed = processed + 1
      local propName = tostringSafe(key)
      if propName == "ClassName" or propName == "Parent" then
        failed = failed + 1
        results[propName] = { ok = false, error = "use className/parentPath fields for ClassName/Parent" }
      else
        local value = decodePropertyValue(rawValue)
        local okSet, setErr = pcall(function() inst[propName] = value end)
        if okSet then
          written = written + 1
          results[propName] = { ok = true }
        else
          failed = failed + 1
          results[propName] = { ok = false, error = truncateString(tostringSafe(setErr), 200) }
        end
      end
    end
  end
  -- Parent last so property writes land before the instance replicates.
  local okParent, parentErr = pcall(function() inst.Parent = parent end)
  if not okParent then
    pcall(function() inst:Destroy() end)
    error("failed to parent new " .. className .. " under " .. parentPath .. ": " .. tostringSafe(parentErr), 0)
  end
  return {
    created = true,
    path = instancePath(inst),
    className = instanceClass(inst),
    name = instanceName(inst),
    properties = results,
    written = written,
    failed = failed,
    truncated = truncated,
    maxProperties = MUTATION_MAX_PROPERTIES,
    undo = "not tracked client-side (host bridge undo ledger records the created instance)",
  }
end

HANDLERS.instance_destroy = function(payload)
  payload = payloadTable(payload)
  if GAME == nil then
    error("missing capability: game (DataModel global not available)", 0)
  end
  local targetPath = payload.path
  if targetPath == nil then targetPath = payload.targetPath end
  if targetPath == nil and type(payload.target) == "string" then targetPath = payload.target end
  if type(targetPath) ~= "string" or trimString(targetPath) == "" then
    error("missing payload field: path (non-empty string expected; the game/DataModel root cannot be destroyed)", 0)
  end
  local inst = resolveInstancePath(trimString(targetPath))
  local isRoot = false
  if inst == GAME then
    isRoot = true
  else
    local okEq, eq = pcall(function() return inst == GAME end)
    if okEq and eq then isRoot = true end
  end
  if isRoot or instanceClass(inst) == "DataModel" then
    error("refusing to destroy the DataModel root (game)", 0)
  end
  local info = {
    path = instancePath(inst),
    name = instanceName(inst),
    className = instanceClass(inst),
  }
  local okDestroy, destroyErr = pcall(function() return inst:Destroy() end)
  if not okDestroy then
    error("destroy failed for " .. tostringSafe(info.path) .. ": " .. tostringSafe(destroyErr), 0)
  end
  return {
    destroyed = true,
    path = info.path,
    name = info.name,
    className = info.className,
    undo = "not tracked client-side (host bridge undo ledger records what was destroyed)",
  }
end

----------------------------------------------------------------------
-- Remote flow recorder + CFrame bookmarks.
--
-- Contract shared with the host summarizer:
--   * __ROBLOX_MCP_FLOW__ = { recording = bool, entries = {}, orig = nil }
--     Events are { t = <ms>, remote = <full name or Name>, method = <string>,
--     args = <serialized arg array> }.
--   * flow_start resets the buffer and installs a __namecall hookmetamethod
--     wrapper (requires hookmetamethod + getnamecallmethod). Missing
--     capability is a SOFT error: { recording = false, error = "..." }.
--     The hook records only FireServer / InvokeServer / FireClient /
--     InvokeClient while recording is on, then ALWAYS forwards to orig.
--     Buffer cap FLOW_BM.CAP = 50000, oldest dropped.
--   * flow_events returns the newest `limit` entries (default 100) and
--     clears the buffer when clear == true.
--   * flow_stop sets recording=false; restores orig via restorefunction when
--     available, otherwise leaves the hook as a pass-through (best effort).
--   * __ROBLOX_MCP_BOOKMARKS__ = { name -> { cf = {12 CFrame components},
--     at = epoch seconds } }. bookmark_goto rebuilds the CFrame with
--     CFrame.new(12 components) and zeroes velocities (pcall-guarded).
----------------------------------------------------------------------

-- Consolidated into ONE table local: Luau caps a chunk at 200 local
-- registers and this loader is close; per-name locals here broke compile.
local FLOW_BM = {
  KEY = "__ROBLOX_MCP_FLOW__",
  BM_KEY = "__ROBLOX_MCP_BOOKMARKS__",
  CAP = 50000,
  DEF_LIMIT = 100,
  MAX_ARGS = 16,
  ARG_CAP = 512,
  METHODS = {
    FireServer = true,
    InvokeServer = true,
    FireClient = true,
    InvokeClient = true,
  },
}

FLOW_BM.store = function()
  local stored = safeIndex(GENv, FLOW_BM.KEY)
  if type(stored) == "table" then return stored end
  local store = { recording = false, entries = {}, orig = nil }
  setEnvKey(GENv, FLOW_BM.KEY, store)
  return store
end

FLOW_BM.remoteName = function(selfInst)
  if isInstanceValue(selfInst) then
    local okFull, full = pcall(function() return selfInst:GetFullName() end)
    if okFull and type(full) == "string" and full ~= "" then return full end
    return instanceName(selfInst)
  end
  return tostringSafe(selfInst)
end

FLOW_BM.serializeArgs = function(argsPack)
  local out = {}
  local n = argsPack.n
  if n > FLOW_BM.MAX_ARGS then n = FLOW_BM.MAX_ARGS end
  for i = 1, n do
    local ok, sv = pcall(serializeValue, argsPack[i], 1, {})
    if not ok then
      sv = { __type = "unserializable" }
    end
    if type(sv) == "string" and #sv > FLOW_BM.ARG_CAP then
      sv = string.sub(sv, 1, FLOW_BM.ARG_CAP)
    end
    out[i] = sv
  end
  return out
end

FLOW_BM.makeHook = function(store)
  local hook = function(selfInst, ...)
    local argsPack = packResults(...)
    if store.recording == true then
      pcall(function()
        local method = nil
        local gnc = resolveName("getnamecallmethod")
        if isFunctionValue(gnc) then
          local okM, m = pcall(gnc)
          if okM and type(m) == "string" then method = m end
        end
        if method == nil or FLOW_BM.METHODS[method] ~= true then return end
        local entries = store.entries
        if type(entries) ~= "table" then
          entries = {}
          store.entries = entries
        end
        table.insert(entries, {
          t = osClockMs(),
          remote = FLOW_BM.remoteName(selfInst),
          method = method,
          args = FLOW_BM.serializeArgs(argsPack),
        })
        while #entries > FLOW_BM.CAP do
          table.remove(entries, 1)
        end
      end)
    end
    local orig = store.orig
    if isFunctionValue(orig) then
      return orig(selfInst, ...)
    end
    return nil
  end
  local wrap = resolveName("newcclosure")
  if isFunctionValue(wrap) then
    local ok, wrapped = pcall(wrap, hook)
    if ok and isFunctionValue(wrapped) then return wrapped end
  end
  return hook
end

HANDLERS.flow_start = function(payload)
  local store = { recording = true, entries = {}, orig = nil }
  setEnvKey(GENv, FLOW_BM.KEY, store)
  if GAME == nil then
    store.recording = false
    return { recording = false, error = "missing capability: game (DataModel global not available)" }
  end
  local hmm = resolveName("hookmetamethod")
  if not isFunctionValue(hmm) then
    store.recording = false
    return { recording = false, error = "missing capability: hookmetamethod" }
  end
  local gnc = resolveName("getnamecallmethod")
  if not isFunctionValue(gnc) then
    store.recording = false
    return { recording = false, error = "missing capability: getnamecallmethod" }
  end
  local hookFn = FLOW_BM.makeHook(store)
  local ok, orig = pcall(hmm, GAME, "__namecall", hookFn)
  if not ok then
    store.recording = false
    return { recording = false, error = "missing capability: hookmetamethod failed: " .. tostringSafe(orig) }
  end
  store.orig = orig
  LC.registerHook("namecall", "flow_recorder")
  return { recording = true, count = 0, mode = "hookmetamethod" }
end

HANDLERS.flow_events = function(payload)
  payload = payloadTable(payload)
  local store = FLOW_BM.store()
  local entries = type(store.entries) == "table" and store.entries or {}
  local limit = numField(payload, "limit", FLOW_BM.DEF_LIMIT)
  limit = math.floor(limit)
  if limit < 0 then limit = 0 end
  local startIdx = 1
  if #entries > limit then startIdx = #entries - limit + 1 end
  local out = {}
  for i = startIdx, #entries do
    table.insert(out, entries[i])
  end
  local cleared = false
  if payload.clear == true then
    store.entries = {}
    setEnvKey(GENv, FLOW_BM.KEY, store)
    cleared = true
  end
  return {
    events = out,
    count = #out,
    recording = store.recording == true,
    cleared = cleared,
  }
end

HANDLERS.flow_stop = function(payload)
  local store = FLOW_BM.store()
  store.recording = false
  local restored = false
  local rf = resolveName("restorefunction")
  if isFunctionValue(rf) and isFunctionValue(store.orig) then
    local ok = pcall(rf, store.orig)
    if ok then restored = true end
  end
  if restored then LC.setHookActive("flow_recorder", false) end
  setEnvKey(GENv, FLOW_BM.KEY, store)
  local entries = type(store.entries) == "table" and store.entries or {}
  return {
    count = #entries,
    recording = false,
    restored = restored,
    note = restored and "recording stopped; original __namecall restored"
      or "recording stopped; any installed __namecall hook remains as a pass-through (restorefunction unavailable or failed)",
  }
end

-- Bookmarks -----------------------------------------------------------


FLOW_BM.bmStore = function()
  local map = safeIndex(GENv, FLOW_BM.BM_KEY)
  if type(map) ~= "table" then
    map = {}
    setEnvKey(GENv, FLOW_BM.BM_KEY, map)
  end
  return map
end

FLOW_BM.hrp = function()
  local players = getService("Players")
  if players == nil then return nil end
  local okLp, lp = pcall(function() return players.LocalPlayer end)
  if not okLp or lp == nil then return nil end
  local okCh, ch = pcall(function() return lp.Character end)
  if not okCh or ch == nil then return nil end
  local okHrp, hrp = pcall(function() return ch:FindFirstChild("HumanoidRootPart") end)
  if not okHrp or hrp == nil then return nil end
  return hrp
end

FLOW_BM.now = function()
  local ok, t = pcall(function() return os.time() end)
  if ok and type(t) == "number" then return t end
  return math.floor(osClockMs() / 1000)
end

HANDLERS.bookmark_save = function(payload)
  payload = payloadTable(payload)
  local name = trimString(strField(payload, "name", ""))
  if name == "" then
    error("missing payload field: name (non-empty string expected)", 0)
  end
  local hrp = FLOW_BM.hrp()
  if hrp == nil then
    error("no character/HumanoidRootPart", 0)
  end
  local okCf, cf = pcall(function() return hrp.CFrame end)
  if not okCf or cf == nil then
    error("no character/HumanoidRootPart", 0)
  end
  -- GetComponents returns 12 VALUES (not a table): capture via pack.
  local okComp, comps = pcall(function() return { cf:GetComponents() } end)
  if not okComp or type(comps) ~= "table" then
    error("failed to read CFrame components: " .. tostringSafe(comps), 0)
  end
  local nums = {}
  for i = 1, 12 do
    local v = comps[i]
    if type(v) ~= "number" then
      error("failed to read CFrame components: expected 12 numbers", 0)
    end
    nums[i] = v
  end
  local map = FLOW_BM.bmStore()
  local at = FLOW_BM.now()
  map[name] = { cf = nums, at = at }
  setEnvKey(GENv, FLOW_BM.BM_KEY, map)
  return { name = name, savedAt = at }
end

HANDLERS.bookmark_list = function(payload)
  local map = FLOW_BM.bmStore()
  local names = {}
  for name, bm in pairs(map) do
    if type(name) == "string" and type(bm) == "table" then
      names[#names + 1] = name
    end
  end
  table.sort(names)
  local out = {}
  for i = 1, #names do
    local bm = map[names[i]]
    out[i] = { name = names[i], at = bm.at }
  end
  return { bookmarks = out }
end

HANDLERS.bookmark_goto = function(payload)
  payload = payloadTable(payload)
  local name = trimString(strField(payload, "name", ""))
  if name == "" then
    error("missing payload field: name (non-empty string expected)", 0)
  end
  local map = FLOW_BM.bmStore()
  local bm = map[name]
  if type(bm) ~= "table" or type(bm.cf) ~= "table" then
    local avail = {}
    for k in pairs(map) do
      if type(k) == "string" then avail[#avail + 1] = k end
    end
    table.sort(avail)
    error("unknown bookmark: " .. tostringSafe(name) .. " (available: "
      .. (#avail > 0 and table.concat(avail, ", ") or "none") .. ")", 0)
  end
  local comps = bm.cf
  if #comps ~= 12 then
    error("bookmark data corrupt: expected 12 CFrame components", 0)
  end
  local hrp = FLOW_BM.hrp()
  if hrp == nil then
    error("no character/HumanoidRootPart", 0)
  end
  local cframeLib = resolveName("CFrame")
  if cframeLib == nil then
    error("missing capability: CFrame", 0)
  end
  local okNew, newCf = pcall(function()
    return cframeLib.new(comps[1], comps[2], comps[3], comps[4], comps[5], comps[6],
      comps[7], comps[8], comps[9], comps[10], comps[11], comps[12])
  end)
  if not okNew then
    error("failed to build CFrame: " .. tostringSafe(newCf), 0)
  end
  local okSet, setErr = pcall(function() hrp.CFrame = newCf end)
  if not okSet then
    error("failed to set HumanoidRootPart CFrame: " .. tostringSafe(setErr), 0)
  end
  pcall(function()
    local v3 = resolveName("Vector3")
    if v3 ~= nil and isFunctionValue(v3.new) then
      hrp.AssemblyLinearVelocity = v3.new(0, 0, 0)
      hrp.AssemblyAngularVelocity = v3.new(0, 0, 0)
    end
  end)
  return { name = name, moved = true }
end

HANDLERS.bookmark_delete = function(payload)
  payload = payloadTable(payload)
  local name = trimString(strField(payload, "name", ""))
  if name == "" then
    error("missing payload field: name (non-empty string expected)", 0)
  end
  local map = FLOW_BM.bmStore()
  local existed = map[name] ~= nil
  map[name] = nil
  setEnvKey(GENv, FLOW_BM.BM_KEY, map)
  return { name = name, deleted = existed }
end

----------------------------------------------------------------------
-- UI text extraction: readable text from PlayerGui + CoreGui.
--
-- Same register discipline as FLOW_BM above: Luau caps a chunk at 200
-- local registers and this loader is close, so this section adds ZERO
-- new top-level locals - every helper is nested inside the handler body
-- and HANDLERS.ui_text needs no local for itself.
----------------------------------------------------------------------

-- ui_text: walk LocalPlayer.PlayerGui and (when resolvable) gethui()'s
-- CoreGui, collecting TextLabel/TextButton/TextBox Text values.
-- payload: { limit? = 500 (clamped 1..2000), includeHidden? = false }.
-- Visibility: unless includeHidden == true, an entry is skipped when its
-- own or an ancestor's Visible reads false, or when AbsoluteSize reads
-- 0x0. Property reads are pcall-guarded; a read error counts as visible.
-- Returns { entries, count, truncated, roots } with entries sorted by
-- path: { path, name, className, text (<= 200 chars) }.
HANDLERS.ui_text = function(payload)
  payload = payloadTable(payload)
  local limit = numField(payload, "limit", 500)
  if limit < 0 then error("invalid_argument: limit must be >= 0 (got " .. tostring(limit) .. ")", 0) end
  if limit > 200000 then limit = 200000 end
  local includeHidden = payload.includeHidden == true
 -- Root selection : PlayerGui by default; CoreGui only on request.
  -- gethui() is the executor's CoreGui, whose LoaderGate key-gate UI is NOT
  -- game text: it is excluded unless includeExecutorUi is set.
  local includeExecutorUi = payload.includeExecutorUi == true
  local wantPlayerGui, wantCoreGui = true, payload.includeCoreGui == true
  local rootsArg = payload.roots
  if rootsArg ~= nil then
    wantPlayerGui, wantCoreGui = false, false
    local function rootWanted(name)
      if type(rootsArg) == "string" then return ciContains(rootsArg, name) end
      if type(rootsArg) == "table" then
        for ri = 1, #rootsArg do
          if ciContains(tostringSafe(rootsArg[ri]), name) then return true end
        end
      end
      return false
    end
    wantPlayerGui = rootWanted("PlayerGui")
    wantCoreGui = rootWanted("CoreGui")
    if not wantPlayerGui and not wantCoreGui then
      error("invalid_argument: roots must name PlayerGui and/or CoreGui (got " .. tostringSafe(rootsArg) .. ")", 0)
    end
  end

  local function readProp(inst, prop)
    local ok, v = pcall(function() return inst[prop] end)
    if ok then return v end
    return nil
  end

  local function entryPath(inst)
    local ok, full = pcall(function() return inst:GetFullName() end)
    if ok and type(full) == "string" and full ~= "" then return full end
    return instanceName(inst)
  end

  -- Self + ancestors up to the walked root: an explicit Visible == false
  -- hides; unreadable (erroring) properties stay lenient (visible).
  local function visibleChain(inst, root)
    local cur = inst
    local steps = 0
    while cur ~= nil and steps < 100 do
      steps = steps + 1
      if readProp(cur, "Visible") == false then return false end
      if cur == root then break end
      cur = readProp(cur, "Parent")
    end
    return true
  end

  local function zeroAbsoluteSize(inst)
    local abs = readProp(inst, "AbsoluteSize")
    if abs == nil then return false end
    local w = readProp(abs, "X")
    local h = readProp(abs, "Y")
    if type(w) == "number" and type(h) == "number" then
      return w == 0 and h == 0
    end
    return false
  end

  local entries = {}
  local roots = {}

  local function walk(root, rootName)
    if not isInstanceValue(root) then return end
    local okDesc, descs = pcall(function() return root:GetDescendants() end)
    if not okDesc or type(descs) ~= "table" then return end
    roots[#roots + 1] = rootName
    local skipExecutorUi = (rootName == "CoreGui") and not includeExecutorUi
    for i = 1, #descs do
      local inst = descs[i]
      local blocked = false
      if skipExecutorUi then
        local okFull, full = pcall(function() return inst:GetFullName() end)
        if okFull and type(full) == "string" and string.find(full, "LoaderGate", 1, true) ~= nil then
          blocked = true
        end
      end
      if not blocked and isInstanceValue(inst) then
        local okIsA, isText = pcall(function()
          return inst:IsA("TextLabel") or inst:IsA("TextButton") or inst:IsA("TextBox")
        end)
        if okIsA and isText then
          local text = readProp(inst, "Text")
          if type(text) == "string" and trimString(text) ~= "" then
            local keep = true
            if not includeHidden then
              if not visibleChain(inst, root) then keep = false end
              if keep and zeroAbsoluteSize(inst) then keep = false end
            end
            if keep then
              entries[#entries + 1] = {
                path = entryPath(inst),
                name = instanceName(inst),
                className = instanceClass(inst),
                text = string.sub(text, 1, 200),
              }
            end
          end
        end
      end
    end
  end

  local players = getService("Players")
  if wantPlayerGui and players ~= nil then
    local okGui, pg = pcall(function() return players.LocalPlayer.PlayerGui end)
    if okGui and isInstanceValue(pg) then walk(pg, "PlayerGui") end
  end
  local gethuiFn = safeIndex(GENv, "gethui") or safeIndex(_G, "gethui")
  if wantCoreGui and isFunctionValue(gethuiFn) then
    local okHui, hui = pcall(gethuiFn)
    if okHui and isInstanceValue(hui) then walk(hui, "CoreGui") end
  end
  if #roots == 0 then
    error("missing capability: PlayerGui/gethui (no UI root available)", 0)
  end

  table.sort(entries, function(a, b) return a.path < b.path end)
  local truncated = #entries > limit
  if truncated then
    local kept = {}
    for i = 1, limit do kept[i] = entries[i] end
    entries = kept
  end
  return { entries = entries, count = #entries, truncated = truncated, roots = roots }
end

----------------------------------------------------------------------
-- Heap string harvest (heap_strings): gated on getgc. Scans at most
-- maxScan GC entries (default 50000, clamped 1..200000) from
-- getgc(true) - tables included - with a fallback to getgc() for
-- executors whose getgc takes no argument. Pass 1 collects top-level
-- string entries; pass 2 also scans INSIDE tables (some executors
-- expose no top-level strings at all - decrypted VM strings live as
-- table values): string values always, string KEYS only with a query.
-- A candidate string must be >= 4 chars, be
-- printable-ish (any control char other than \t or \n via pattern
-- rejects it), and - when query is a non-empty string - contain query
-- via case-insensitive plain find. Dedupe via a seen set, cap at limit
-- (default 200, clamped 1..1000), then table.sort.
-- Per-entry pcall isolates a bad entry; the loop never yields and only
-- stops by maxScan. Returns { strings, count, scanned, truncated, query }
-- where truncated is true when more entries existed beyond maxScan or
-- candidates were dropped by the limit. Zero new top-level locals
-- (Luau 200-register cap): helpers live inside the handler body.
----------------------------------------------------------------------

HANDLERS.heap_strings = function(payload)
  payload = payloadTable(payload)
  local getgcFn = resolveName("getgc")
  if not isFunctionValue(getgcFn) then
    error("missing capability: getgc", 0)
  end
  local okGc, heap = pcall(getgcFn, true)
  if not okGc then
    okGc, heap = pcall(getgcFn)
  end
  if not okGc then
    error("getgc failed: " .. tostringSafe(heap), 0)
  end
  if type(heap) ~= "table" then
    error("getgc returned " .. typeofSafe(heap) .. " (table expected)", 0)
  end

  local query = payload.query
  if type(query) ~= "string" or trimString(query) == "" then
    query = nil
  end
  local queryLower = nil
  if query ~= nil then queryLower = string.lower(query) end

  local limit = numField(payload, "limit", 100000)
  limit = math.floor(limit)
  if limit < 1 then limit = 1 end
  if limit > 200000 then limit = 200000 end

  local maxScan = numField(payload, "maxScan", 50000)
  maxScan = math.floor(maxScan)
  if maxScan < 1 then maxScan = 1 end
  if maxScan > 200000 then maxScan = 200000 end

  local total = #heap
  local scanLimit = total
  if scanLimit > maxScan then scanLimit = maxScan end

  local seen = {}
  local strings = {}
  local scanned = 0
  local dropped = false

  local function considerStr(v)
    if type(v) ~= "string" then return end
    if #v < 4 then return end
    local probe = string.gsub(v, "[\t\n]", "")
    if string.find(probe, "%c") ~= nil then return end
    if queryLower ~= nil and string.find(string.lower(v), queryLower, 1, true) == nil then
      return
    end
    if seen[v] ~= nil then return end
    if #strings >= limit then
      dropped = true
      return
    end
    seen[v] = true
    strings[#strings + 1] = v
  end

  for i = 1, scanLimit do
    scanned = scanned + 1
    pcall(function() considerStr(heap[i]) end)
  end

  -- Pass 2: strings INSIDE tables. Some executors (Frost) expose no
  -- top-level strings via getgc at all; decrypted VM strings live as
  -- table values (environments/module tables). Same collect rules;
  -- string KEYS are also collected when a query is active. Budget is a
  -- separate maxScan pair-examination allowance; `scanned` reports both.
  local pairBudget = maxScan
  local pairScanned = 0
  for i = 1, scanLimit do
    if pairScanned >= pairBudget or #strings >= limit then break end
    local v = heap[i]
    if type(v) == "table" then
      pcall(function()
        for kk, vv in pairs(v) do
          pairScanned = pairScanned + 1
          if pairScanned > pairBudget then break end
          if type(vv) == "string" then considerStr(vv) end
          if queryLower ~= nil and type(kk) == "string" then considerStr(kk) end
        end
      end)
    end
  end
  scanned = scanned + pairScanned
  if pairScanned > pairBudget then dropped = true end

  table.sort(strings)
  local truncated = dropped or total > scanLimit
  return {
    strings = strings,
    count = #strings,
    scanned = scanned,
    truncated = truncated,
    query = query,
  }
end
end)()

----------------------------------------------------------------------
-- AI-assistance jobs: players_snapshot / workspace_raycast (engine APIs),
-- function_info / function_constants / function_protos (closure
-- inspection via the function-handle store), genv_get / genv_set (typed
-- getgenv access with loader-internal keys refused), script_session_*
-- (long-lived cooperative script sessions), hook_inventory (read-only
-- inventory of loader-installed + AI-registered hooks). Closure-wrapped
-- like the other big sections so these locals never join the main chunk;
-- contents are indented so static region anchors stay stable.
----------------------------------------------------------------------
;(function()
  HANDLERS.players_snapshot = function(payload)
    payload = payloadTable(payload)
    local playersSvc = getService("Players")
    if playersSvc == nil then
      error("missing capability: Players service (game:GetService(\"Players\") failed)", 0)
    end
    local okList, plist = pcall(function() return playersSvc:GetPlayers() end)
    if not okList or type(plist) ~= "table" then
      error("players_snapshot: GetPlayers failed: " .. tostringSafe(plist), 0)
    end
    local cap = math.floor(numField(payload, "limit", 64))
    if cap < 0 then cap = 0 end
    if cap > 64 then cap = 64 end
    local outPlayers = {}
    for i = 1, math.min(#plist, cap) do
      local pl = plist[i]
      local entry = { name = instanceName(pl) }
      local team = safeIndex(pl, "Team")
      if team ~= nil then entry.teamName = instanceName(team) end
      local tc = safeIndex(pl, "TeamColor")
      if tc ~= nil then entry.teamColor = tostringSafe(tc) end
      local ch = safeIndex(pl, "Character")
      if ch ~= nil and isInstanceValue(ch) then
        entry.characterPath = instancePath(ch)
        local hum = nil
        local okHum, humFound = pcall(function() return ch:FindFirstChildOfClass("Humanoid") end)
        if okHum then hum = humFound end
        if hum == nil then hum = safeIndex(ch, "Humanoid") end
        if hum ~= nil then
          entry.health = tonumber(safeIndex(hum, "Health"))
          entry.maxHealth = tonumber(safeIndex(hum, "MaxHealth"))
        end
        local head = nil
        local okHead, headFound = pcall(function() return ch:FindFirstChild("Head") end)
        if okHead then head = headFound end
        if head ~= nil then
          local hp = safeIndex(head, "Position")
          if hp ~= nil then entry.headPosition = serializeValue(hp, 1, {}) end
        end
        local root = nil
        local okRoot, rootFound = pcall(function() return ch:FindFirstChild("HumanoidRootPart") end)
        if okRoot then root = rootFound end
        if root ~= nil then
          local rp = safeIndex(root, "Position")
          if rp ~= nil then entry.rootPosition = serializeValue(rp, 1, {}) end
        end
      end
      entry.alive = entry.health ~= nil and entry.health > 0
      outPlayers[#outPlayers + 1] = entry
    end
    return {
      players = outPlayers, count = #outPlayers, total = #plist,
      truncated = #plist > cap,
    }
  end

  HANDLERS.workspace_raycast = function(payload)
    payload = payloadTable(payload)
    if GAME == nil then error("missing capability: game (DataModel global not available)", 0) end
    local function toVec3(v, field)
      if type(v) == "table" and v.__type == "Vector3" then
        local okD, dv = pcall(deserializeValue, v, 0)
        if okD and dv ~= nil then return dv end
      elseif type(v) == "table" then
        local vx = tonumber(v.x) or tonumber(v[1])
        local vy = tonumber(v.y) or tonumber(v[2])
        local vz = tonumber(v.z) or tonumber(v[3])
        if vx ~= nil and vy ~= nil and vz ~= nil then
          local okN, nv = pcall(deserializeValue, { __type = "Vector3", x = vx, y = vy, z = vz }, 0)
          if okN and nv ~= nil then return nv end
        end
      end
      error("invalid_argument: workspace_raycast " .. field .. " must be [x,y,z] or a Vector3 tag", 0)
    end
    local origin = toVec3(payload.origin, "origin")
    local direction = toVec3(payload.direction, "direction")
    local ws = getService("Workspace")
    if ws == nil then error("missing capability: Workspace service", 0) end
    if not isFunctionValue(safeIndex(ws, "Raycast")) then
      error("missing capability: Workspace:Raycast", 0)
    end
    local filterInstances = payload.filterInstances
    local filterInclude = payload.filterInclude
    if payload.filter ~= nil then
      if type(payload.filter) ~= "table" then
        error("invalid_argument: workspace_raycast filter must be an object like "
          .. "{instances=[...], include=bool} (got " .. typeofSafe(payload.filter) .. ")", 0)
      end
      if filterInstances == nil then filterInstances = payload.filter.instances end
      if filterInclude == nil then filterInclude = payload.filter.include end
    end
    -- The filter container must be an ARRAY. A bare path string, any other
    -- non-table, or an unwrapped tagged/dictionary table (# == 0 but with
    -- keys, e.g. a single {__type="Instance",path=...}) would slip past the
    -- #>0 guard at the resolution loop and silently raycast unfiltered.
    -- An explicitly empty array {} is the one #==0 case that legitimately
    -- means an empty filter list, so it stays allowed.
    if filterInstances ~= nil and type(filterInstances) ~= "table" then
      error("invalid_argument: workspace_raycast filterInstances must be an array of "
        .. "Instances, path strings, or tagged Instances (got "
        .. typeofSafe(filterInstances) .. ")", 0)
    end
    if type(filterInstances) == "table" and #filterInstances == 0
      and next(filterInstances) ~= nil then
      error("invalid_argument: workspace_raycast filterInstances must be an array of "
        .. "Instances, path strings, or tagged Instances "
        .. "(wrap a single tagged Instance in an array)", 0)
    end
    local params = nil
    local rpcCtor = safeIndex(GENv, "RaycastParams") or safeIndex(_G, "RaycastParams")
    if rpcCtor ~= nil then
      local okP, made = pcall(function() return rpcCtor.new() end)
      if okP then params = made end
    end
    -- Resolve filter instances BEFORE the params pcall below: a resolution
    -- error raised inside that pcall would be swallowed and the raycast
    -- would silently run unfiltered. Tagged {__type="Instance",path} tables
    -- revive through deserializeValue like every other tagged value.
    local resolvedFilter = nil
    if type(filterInstances) == "table" and #filterInstances > 0 then
      resolvedFilter = {}
      for fi = 1, #filterInstances do
        local cand = filterInstances[fi]
        if isInstanceValue(cand) then
          resolvedFilter[#resolvedFilter + 1] = cand
        elseif type(cand) == "string" then
          local okR, instFound = pcall(resolveInstancePath, cand)
          if okR and isInstanceValue(instFound) then
            resolvedFilter[#resolvedFilter + 1] = instFound
          else
            error("workspace_raycast: filter.instances[" .. tostring(fi)
              .. "] path '" .. cand .. "' did not resolve to an Instance", 0)
          end
        elseif type(cand) == "table" then
          local okD, revived = pcall(deserializeValue, cand, 0)
          if okD and isInstanceValue(revived) then
            resolvedFilter[#resolvedFilter + 1] = revived
          else
            error("workspace_raycast: filter.instances[" .. tostring(fi)
              .. "] is a tagged value that did not resolve to an Instance "
              .. "(pass an Instance path string or {__type=\"Instance\", path=...})", 0)
          end
        else
          error("workspace_raycast: filter.instances[" .. tostring(fi)
            .. "] must be an Instance, a path string, or a tagged Instance (got "
            .. typeofSafe(cand) .. ")", 0)
        end
      end
    end
    local wantParams = payload.ignoreWater == true
      or (resolvedFilter ~= nil and #resolvedFilter > 0)
    if wantParams and params == nil then
      error("workspace_raycast: RaycastParams is not available in this environment "
        .. "(filter/ignoreWater cannot be applied; refusing to raycast unfiltered)", 0)
    end
    -- Resolve the FilterType item OUTSIDE the params pcall below: when an
    -- filterInclude is set but Enum.RaycastFilterType.Include is
    -- unavailable, that must be a typed error, not a silently-unfiltered
    -- (default Exclude) raycast. Exclude needs no item: Exclude is the
    -- RaycastParams default, so a nil item still applies the filter.
    local filterTypeItem = nil
    if resolvedFilter ~= nil and #resolvedFilter > 0 then
      local enumG = safeIndex(GENv, "Enum") or safeIndex(_G, "Enum")
      local rft = enumG ~= nil and safeIndex(enumG, "RaycastFilterType") or nil
      local wantedName = filterInclude == true and "Include" or "Exclude"
      filterTypeItem = rft ~= nil and safeIndex(rft, wantedName) or nil
      if filterInclude == true and filterTypeItem == nil then
        error("missing capability: Enum.RaycastFilterType.Include "
          .. "(required for workspace_raycast filterInclude)", 0)
      end
    end
    if params ~= nil then
      local okParamsSet, paramsErr = pcall(function()
        if payload.ignoreWater == true then params.IgnoreWater = true end
        if resolvedFilter ~= nil and #resolvedFilter > 0 then
          params.FilterDescendantsInstances = resolvedFilter
          if filterTypeItem ~= nil then params.FilterType = filterTypeItem end
        end
      end)
      if not okParamsSet and wantParams then
        error("workspace_raycast: applying RaycastParams failed: " .. tostringSafe(paramsErr), 0)
      end
    end
    local okHit, hitRes = pcall(function() return ws:Raycast(origin, direction, params) end)
    if not okHit then
      error("workspace_raycast: Raycast failed: " .. tostringSafe(hitRes), 0)
    end
    if hitRes == nil then return { hit = false } end
    local hitInst = safeIndex(hitRes, "Instance")
    local matName = nil
    local mat = safeIndex(hitRes, "Material")
    if mat ~= nil then
      local mn = safeIndex(mat, "Name")
      matName = type(mn) == "string" and mn or tostringSafe(mat)
    end
    return {
      hit = true,
      instancePath = hitInst ~= nil and instancePath(hitInst) or nil,
      position = serializeValue(safeIndex(hitRes, "Position"), 1, {}),
      normal = serializeValue(safeIndex(hitRes, "Normal"), 1, {}),
      material = matName,
    }
  end

  local function functionConstantValue(v)
    if type(v) == "string" then return truncateString(v, 500) end
    return serializeValue(v, 1, {})
  end

  HANDLERS.function_info = function(payload)
    payload = payloadTable(payload)
    local fn, resolvedVia = LC.resolveFunction(payload)
    local getinfoFn = resolveName("debug.getinfo")
    if getinfoFn == nil and type(debug) == "table" then getinfoFn = debug.getinfo end
    if getinfoFn == nil then getinfoFn = resolveName("getinfo") end
    if not isFunctionValue(getinfoFn) then
      error("missing capability: debug.getinfo, getinfo", 0)
    end
    local okInfo, info = pcall(getinfoFn, fn)
    if not okInfo or type(info) ~= "table" then
      error("function_info: debug.getinfo failed: " .. tostringSafe(info), 0)
    end
    return {
      functionHandle = LC.registerFunction(fn),
      resolvedVia = resolvedVia,
      source = type(info.source) == "string" and info.source or nil,
      short_src = type(info.short_src) == "string" and info.short_src or nil,
      linedefined = tonumber(info.linedefined),
      lastline = tonumber(info.lastline),
      nups = tonumber(info.nups),
      nparams = tonumber(info.nparams),
      isvararg = info.isvararg == true,
      what = type(info.what) == "string" and info.what or nil,
      name = type(info.name) == "string" and info.name or nil,
      namewhat = type(info.namewhat) == "string" and info.namewhat or nil,
    }
  end

  HANDLERS.function_constants = function(payload)
    payload = payloadTable(payload)
    local fn, resolvedVia = LC.resolveFunction(payload)
    local cap = math.floor(numField(payload, "limit", 200))
    if cap < 1 then cap = 1 end
    if cap > 500 then cap = 500 end
    local getConstsFn = resolveName("debug.getconstants")
    if getConstsFn == nil and type(debug) == "table" then getConstsFn = debug.getconstants end
    local consts = {}
    local constSource = nil
    local truncated = false
    if isFunctionValue(getConstsFn) then
      constSource = "debug.getconstants"
      local okK, raw = pcall(getConstsFn, fn)
      if not okK or type(raw) ~= "table" then
        error("function_constants: debug.getconstants failed: " .. tostringSafe(raw), 0)
      end
      truncated = #raw > cap
      for ci = 1, math.min(#raw, cap) do
        consts[#consts + 1] = functionConstantValue(raw[ci])
      end
    else
      local getConstFn = resolveName("debug.getconstant")
      if getConstFn == nil and type(debug) == "table" then getConstFn = debug.getconstant end
      if not isFunctionValue(getConstFn) then
        error("missing capability: debug.getconstants, debug.getconstant", 0)
      end
      constSource = "debug.getconstant"
      for ci = 1, cap do
        local okC, cv = pcall(getConstFn, fn, ci)
        if not okC or cv == nil then break end
        consts[#consts + 1] = functionConstantValue(cv)
      end
      local okMore, extra = pcall(getConstFn, fn, #consts + 1)
      truncated = okMore and extra ~= nil
    end
    return {
      functionHandle = LC.registerFunction(fn),
      resolvedVia = resolvedVia,
      constants = consts,
      count = #consts,
      truncated = truncated,
      source = constSource,
    }
  end

  HANDLERS.function_protos = function(payload)
    payload = payloadTable(payload)
    local fn, resolvedVia = LC.resolveFunction(payload)
    local getProtosFn = resolveName("debug.getprotos")
    if getProtosFn == nil and type(debug) == "table" then getProtosFn = debug.getprotos end
    if not isFunctionValue(getProtosFn) then
      error("missing capability: debug.getprotos", 0)
    end
    local okP, protos = pcall(getProtosFn, fn)
    if not okP or type(protos) ~= "table" then
      error("function_protos: debug.getprotos failed: " .. tostringSafe(protos), 0)
    end
    local cap = math.floor(numField(payload, "limit", 100))
    if cap < 1 then cap = 1 end
    if cap > 200 then cap = 200 end
    local getinfoFn = resolveName("debug.getinfo")
    if getinfoFn == nil and type(debug) == "table" then getinfoFn = debug.getinfo end
    if getinfoFn == nil then getinfoFn = resolveName("getinfo") end
    local outProtos = {}
    for pi = 1, math.min(#protos, cap) do
      local child = protos[pi]
      local item = { index = pi, functionHandle = LC.registerFunction(child) }
      if isFunctionValue(child) and isFunctionValue(getinfoFn) then
        local okI, info = pcall(getinfoFn, child)
        if okI and type(info) == "table" then
          item.name = type(info.name) == "string" and info.name or nil
          item.short_src = type(info.short_src) == "string" and info.short_src or nil
          item.linedefined = tonumber(info.linedefined)
        end
      end
      outProtos[#outProtos + 1] = item
    end
    return {
      functionHandle = LC.registerFunction(fn),
      resolvedVia = resolvedVia,
      protos = outProtos,
      count = #outProtos,
      truncated = #protos > cap,
    }
  end

  local GENV_DENY_PREFIX = "__ROBLOX_MCP_"
  local function genvEnv()
    local getgenvFn = resolveName("getgenv")
    if isFunctionValue(getgenvFn) then
      local okE, env = pcall(getgenvFn)
      if okE and type(env) == "table" then return env end
    end
    return GENv
  end
  local function genvCheckKey(key, tool)
    if type(key) ~= "string" or trimString(key) == "" then
      error("missing payload field: key (string expected)", 0)
    end
    if #key > 128 then
      error("invalid_argument: " .. tool .. " key exceeds 128 chars", 0)
    end
    if string.sub(key, 1, #GENV_DENY_PREFIX) == GENV_DENY_PREFIX then
      error(tool .. ": key '" .. key .. "' is loader-internal (__ROBLOX_MCP_* state: guard, sessions, "
        .. "hooks, spy/flow stores, teleport shadow) and is refused", 0)
    end
    return key
  end

  HANDLERS.genv_get = function(payload)
    payload = payloadTable(payload)
    local key = genvCheckKey(payload.key, "genv_get")
    local env = genvEnv()
    if type(env) ~= "table" then error("missing capability: getgenv", 0) end
    local v = safeIndex(env, key)
    return { key = key, present = v ~= nil, value = serializeValue(v, 3, {}) }
  end

  HANDLERS.genv_set = function(payload)
    payload = payloadTable(payload)
    local key = genvCheckKey(payload.key, "genv_set")
    local rawValue = payload.value
    local estOk, est = pcall(estimateSerializedBytes, rawValue, 65536)
    if estOk and type(est) == "number" and est > 65536 then
      error("invalid_argument: genv_set value exceeds 65536 serialized bytes", 0)
    end
    local okD, value = pcall(deserializeValue, rawValue, 0)
    if not okD then
      error("genv_set: value failed to deserialize: " .. tostringSafe(value), 0)
    end
    local env = genvEnv()
    if type(env) ~= "table" then error("missing capability: getgenv", 0) end
    local okSet, setErr = pcall(function() env[key] = value end)
    if not okSet then error("genv_set: write failed: " .. tostringSafe(setErr), 0) end
    return { key = key, ok = true, value = serializeValue(safeIndex(env, key), 2, {}) }
  end

  local SESSIONS_ENV_KEY = "__ROBLOX_MCP_SESSIONS"
  local function sessionsStore()
    if type(STATE.scriptSessions) ~= "table" then STATE.scriptSessions = {} end
    if type(STATE.scriptSessionSeq) ~= "number" then STATE.scriptSessionSeq = 0 end
    return STATE.scriptSessions
  end
  local function sessionsEnvTable()
    local env = genvEnv()
    local box = safeIndex(env, SESSIONS_ENV_KEY)
    if type(box) ~= "table" then
      box = {}
      pcall(function() env[SESSIONS_ENV_KEY] = box end)
    end
    return box
  end
  local function sessionRunning(rec)
    if type(rec) ~= "table" then return false end
    local th = rec.thread
    if th ~= nil then
      local okS, st = pcall(function() return coroutine.status(th) end)
      if okS and type(st) == "string" then return st == "running" or st == "suspended" end
    end
    return rec.running == true and rec.stopRequested ~= true
  end

  HANDLERS.script_session_start = function(payload)
    payload = payloadTable(payload)
    local code = payload.code
    if type(code) ~= "string" then error("missing payload field: code (string expected)", 0) end
    local loadstringFn = resolveName("loadstring")
    if not isFunctionValue(loadstringFn) then error("missing capability: loadstring", 0) end
    local sessions = sessionsStore()
    local id = payload.id
    if type(id) ~= "string" or trimString(id) == "" then
      STATE.scriptSessionSeq = STATE.scriptSessionSeq + 1
      id = "session_" .. tostring(STATE.scriptSessionSeq)
    end
    local replaced = false
    local prev = sessions[id]
    if type(prev) == "table" and sessionRunning(prev) then
      replaced = true
      if type(prev.stopFlag) == "table" then prev.stopFlag.stop = true end
      prev.stopRequested = true
    end
    -- Publish the stop flag BEFORE loadstring and spawn so the chunk can
    -- poll it from its first line; Luau threads cannot be hard-killed.
    local stopFlag = { stop = false }
    local envBox = sessionsEnvTable()
    pcall(function() envBox[id] = stopFlag end)
    local rec = {
      id = id, startedAtMs = osClockMs(), startedAt = osDateISO(),
      stopFlag = stopFlag, stopRequested = false, running = false, thread = nil,
    }
    sessions[id] = rec
    local okLoad, loadedFn, loadErr = pcall(loadstringFn, code)
    if not okLoad or not isFunctionValue(loadedFn) then
      rec.running = false
      return {
        id = id, ok = false, replaced = replaced,
        error = "loadstring failed: " .. tostringSafe(loadErr or loadedFn),
      }
    end
    -- spawnedOk tracks task.spawn availability+success itself: some
    -- executors' task.spawn returns nil while still running the chunk, so
    -- keying the coroutine fallback on a nil thread would run it twice.
    -- The fallback fires ONLY when spawn was unavailable or failed.
    local th = nil
    local spawnedOk = false
    if TASK ~= nil and isFunctionValue(safeIndex(TASK, "spawn")) then
      local okSpawn, spawned = pcall(function() return TASK.spawn(loadedFn) end)
      if okSpawn then
        spawnedOk = true
        th = spawned
      end
    end
    if not spawnedOk then
      local okCreate, created = pcall(function() return coroutine.create(loadedFn) end)
      if okCreate then th = created end
      if th ~= nil then pcall(function() return coroutine.resume(th) end) end
      spawnedOk = th ~= nil
    end
    rec.thread = th
    rec.running = spawnedOk
    return { id = id, ok = spawnedOk, replaced = replaced, running = rec.running }
  end

  HANDLERS.script_session_stop = function(payload)
    payload = payloadTable(payload)
    local id = payload.id
    if type(id) ~= "string" or trimString(id) == "" then
      error("missing payload field: id (string expected)", 0)
    end
    local rec = sessionsStore()[id]
    if type(rec) ~= "table" then
      error("script_session_stop: unknown session '" .. id .. "' (see script_session_list)", 0)
    end
    rec.stopRequested = true
    if type(rec.stopFlag) == "table" then rec.stopFlag.stop = true end
    local envBox = safeIndex(genvEnv(), SESSIONS_ENV_KEY)
    if type(envBox) == "table" then
      local flag = safeIndex(envBox, id)
      if type(flag) == "table" then flag.stop = true end
    end
    return { id = id, stopRequested = true, running = sessionRunning(rec) }
  end

  HANDLERS.script_session_list = function(payload)
    local sessions = sessionsStore()
    local now = osClockMs()
    local outSessions = {}
    for sid, rec in pairs(sessions) do
      if type(rec) == "table" then
        local startedMs = tonumber(rec.startedAtMs) or now
        outSessions[#outSessions + 1] = {
          id = rec.id or sid,
          startedAt = rec.startedAt,
          ageMs = math.max(0, now - startedMs),
          running = sessionRunning(rec),
          stopRequested = rec.stopRequested == true,
        }
      end
    end
    table.sort(outSessions, function(a, b) return tostringSafe(a.id) < tostringSafe(b.id) end)
    return { sessions = outSessions, count = #outSessions }
  end

  HANDLERS.hook_inventory = function(payload)
    local hooks = {}
    local registry = LC.hookRegistry()
    local spyActive = false
    local flowActive = false
    for hid, entry in pairs(registry) do
      if type(entry) == "table" then
        local item = {
          id = entry.id or hid,
          kind = entry.kind or "unknown",
          owner = entry.owner or "loader",
          installedAt = entry.installedAt,
          installedAtIso = entry.installedAtIso,
          active = entry.active == true,
        }
        if entry.id == "remote_spy_namecall" then spyActive = item.active end
        if entry.id == "flow_recorder" then flowActive = item.active end
        hooks[#hooks + 1] = item
      end
    end
    -- AI-registered opt-ins live outside STATE; read them, never write.
    local aiHooks = safeIndex(genvEnv(), "__ROBLOX_MCP_HOOKS__")
    if type(aiHooks) == "table" then
      local aiCount = 0
      for hid, entry in pairs(aiHooks) do
        aiCount = aiCount + 1
        if aiCount > 100 then break end
        if type(entry) == "table" then
          local active = entry.active
          if type(active) ~= "boolean" then active = entry.restore ~= nil end
          hooks[#hooks + 1] = {
            id = tostringSafe(hid),
            kind = type(entry.kind) == "string" and entry.kind or "ai",
            owner = "ai",
            installedAt = entry.installedAt,
            active = active == true,
            fired = tonumber(entry.fired),
          }
        end
      end
    end
    -- Live session state is also a conflict signal: both namecall hooks on
    -- game at once means one wraps the other (pass-through risk on stop).
    local spyState = safeIndex(GENv, SPY_ENV_KEY)
    local spyInfo = nil
    if type(spyState) == "table" then
      spyActive = spyActive or spyState.active == true
      spyInfo = {
        active = spyState.active == true, hooked = spyState.hooked == true,
        mode = spyState.mode,
      }
    end
    local flowState = safeIndex(GENv, "__ROBLOX_MCP_FLOW__")
    local flowInfo = nil
    if type(flowState) == "table" then
      flowActive = flowActive or flowState.recording == true
      flowInfo = { recording = flowState.recording == true }
    end
    table.sort(hooks, function(a, b) return tostringSafe(a.id) < tostringSafe(b.id) end)
    local conflict = spyActive and flowActive or false
    return {
      hooks = hooks,
      count = #hooks,
      namecallConflict = conflict,
      spy = spyInfo,
      flow = flowInfo,
      note = conflict
        and "WARNING: remote_spy and flow recorder __namecall hooks are both active; one wraps the other"
        or nil,
    }
  end
end)()

----------------------------------------------------------------------
-- Epic2 loader gaps: http_request, the fire family, teleport_queue_write,
-- clipboard_read/write, crypt_op, executor instance lists,
-- compareinstances, identifyexecutor. One-shot closure (Luau 200-local
-- cap): every helper below is closure-local, HANDLERS is the upvalue.
-- Every handler typeof-gates via resolveName/isFunctionValue before any
-- call, pcalls the documented catalog signature only, and names the
-- missing capability in its typed error. Arg shapes come from
-- capabilities.json signatures / probe bodies, cited per handler.
----------------------------------------------------------------------

;(function()
local EPIC2_LIST_CAP = 10000

local function epic2Fn(name)
  local fn = resolveName(name)
  if isFunctionValue(fn) then return fn end
  return nil
end

local function epic2RequireFn(name)
  local fn = resolveName(name)
  if not isFunctionValue(fn) then
    error("missing capability: " .. name .. " (executor does not provide it)", 0)
  end
  return fn
end

local function epic2ResolvePath(pathStr, label)
  local ok, inst = pcall(resolveInstancePath, pathStr)
  if not ok or not isInstanceValue(inst) then
    error(label .. ": could not resolve instance path '" .. tostringSafe(pathStr) .. "': " .. tostringSafe(inst), 0)
  end
  return inst
end

local function epic2PathField(p, label)
  local pathStr = p.path
  if type(pathStr) ~= "string" or trimString(pathStr) == "" then
    error(label .. " requires payload.path (non-empty string expected)", 0)
  end
  return trimString(pathStr)
end

-- The polyfill pack's bridge-backed request, resolved ONLY as this
-- handler's last resort (never for loader transport; see resolveHttpFn):
-- identified by the pack's GENv identity marker / tracking table.
local function epic2PolyfillRequestFn()
  local identityMarker = safeIndex(GENv, "__ROBLOX_MCP_BRIDGE_REQUEST__")
  local tracking = safeIndex(GENv, "__ROBLOX_MCP_POLYFILLS__")
  for _, name in ipairs({ "request", "syn.request" }) do
    local fn = epic2Fn(name)
    if fn ~= nil then
      if (identityMarker ~= nil and fn == identityMarker)
        or (type(tracking) == "table" and tracking[name] == true) then
        return fn, name
      end
    end
  end
  return nil, nil
end

-- http_request {url, method?="GET", headers?, body?, timeoutMs?} ->
-- {ok, status, body, headers?}. Uses resolveHttpFn (request -> http_request
-- -> syn.request -> syn.http_request, the HTTP_CANDIDATES order) with the
-- probe-documented options shape {Url, Method, Headers?, Body?}; empty
-- Headers are omitted (Solara empty-table JSON guard). timeoutMs is
-- validated but NOT forwarded: the catalogued request options carry no
-- timeout field, so inventing one would be guessing an executor API.
-- Bridge token/protocol headers are NOT added: httpRequest() is for
-- bridge calls only, this handler targets caller URLs.
HANDLERS.http_request = function(payload)
  local p = payloadTable(payload)
  local url = p.url
  if type(url) ~= "string" or trimString(url) == "" then
    error("missing payload field: url (non-empty string expected)", 0)
  end
  local method = p.method
  if type(method) ~= "string" or trimString(method) == "" then method = "GET" end
  method = string.upper(trimString(method))
  if p.timeoutMs ~= nil then
    local t = tonumber(p.timeoutMs)
    if t == nil or t ~= t or t < 0 then
      error("invalid_argument: timeoutMs must be a non-negative number (got " .. tostringSafe(p.timeoutMs) .. ")", 0)
    end
  end
  local fn, usedName = resolveHttpFn()
  if fn == nil then
    -- Explicit tool call only: fall back to the polyfill bridge-backed
    -- request last. Its /proxy/http errors (e.g. private-host rejection
    -- for loopback caller URLs) pass through below as typed failures.
    fn, usedName = epic2PolyfillRequestFn()
  end
  if fn == nil then
    error("missing capability: request/http_request/syn.request/syn.http_request (no executor HTTP function; tried: "
      .. table.concat(HTTP_CANDIDATES, ", ") .. ")", 0)
  end
  local opts = { Url = url, Method = method }
  if type(p.headers) == "table" and next(p.headers) ~= nil then opts.Headers = p.headers end
  if p.body ~= nil then
    if type(p.body) == "string" then opts.Body = p.body else opts.Body = tostringSafe(p.body) end
  end
  local ok, resp = pcall(fn, opts)
  if not ok then
    error("http_request via " .. tostringSafe(usedName) .. " failed for " .. method .. " " .. url .. ": " .. tostringSafe(resp), 0)
  end
  if type(resp) == "string" then
    return { ok = true, status = 200, body = resp, headers = {}, via = usedName }
  end
  if type(resp) ~= "table" then
    error("http_request via " .. tostringSafe(usedName) .. " returned " .. typeofSafe(resp) .. ", expected a response table", 0)
  end
  local status = resp.Status
  if status == nil then status = resp.StatusCode end
  if status == nil then status = resp.statusCode end
  if status == nil then status = resp.status end
  if type(status) ~= "number" then status = 0 end
  local respBody = resp.Body
  if respBody == nil then respBody = resp.body end
  if respBody == nil then respBody = "" end
  if type(respBody) ~= "string" then respBody = tostringSafe(respBody) end
  local respHeaders = {}
  local rawHeaders = resp.Headers or resp.headers
  if type(rawHeaders) == "table" then
    for hk, hv in pairs(rawHeaders) do respHeaders[hk] = hv end
  end
  return { ok = true, status = status, body = respBody, headers = respHeaders, via = usedName }
end

-- Fire family. Live signatures are UNVERIFIED per executor; the only call
-- shapes tried are the capabilities.json signatures (firesignal(signal,
-- ...), replicatesignal(signal, ...), fireclickdetector(detector,
-- distance?, event?), fireproximityprompt(promptInst), firetouchinterest
-- (part, target, toggle)) with the signal_extras resolution pattern
-- (resolveInstancePath + pcall'd inst[signalName] index). A failed shape
-- falls back only to the shorter documented prefix of the same signature.

HANDLERS.firesignal = function(payload)
  local p = payloadTable(payload)
  local path = epic2PathField(p, "firesignal")
  local signalName = p.signalName
  if type(signalName) ~= "string" or signalName == "" then
    error("firesignal requires payload.signalName", 0)
  end
  local fn = epic2RequireFn("firesignal")
  local inst = epic2ResolvePath(path, "firesignal")
  local okSig, sig = pcall(function() return inst[signalName] end)
  if not okSig or sig == nil then
    error("firesignal could not resolve signal '" .. signalName .. "' on " .. path .. ": " .. tostringSafe(sig), 0)
  end
  local okCall, err
  if type(p.args) == "table" then
    okCall, err = pcall(fn, sig, unpackArgs(p.args, 1, #p.args))
  else
    okCall, err = pcall(fn, sig)
  end
  if not okCall then error("firesignal failed: " .. tostringSafe(err), 0) end
  return { ok = true, fired = "firesignal", path = path, signalName = signalName }
end

HANDLERS.replicatesignal = function(payload)
  local p = payloadTable(payload)
  local path = epic2PathField(p, "replicatesignal")
  local signalName = p.signalName
  if type(signalName) ~= "string" or signalName == "" then
    error("replicatesignal requires payload.signalName", 0)
  end
  local fn = epic2RequireFn("replicatesignal")
  local inst = epic2ResolvePath(path, "replicatesignal")
  local okSig, sig = pcall(function() return inst[signalName] end)
  if not okSig or sig == nil then
    error("replicatesignal could not resolve signal '" .. signalName .. "' on " .. path .. ": " .. tostringSafe(sig), 0)
  end
  local okCall, err
  if type(p.args) == "table" then
    okCall, err = pcall(fn, sig, unpackArgs(p.args, 1, #p.args))
  else
    okCall, err = pcall(fn, sig)
  end
  if not okCall then error("replicatesignal failed: " .. tostringSafe(err), 0) end
  return { ok = true, fired = "replicatesignal", path = path, signalName = signalName }
end

HANDLERS.fireclickdetector = function(payload)
  local p = payloadTable(payload)
  local path = epic2PathField(p, "fireclickdetector")
  local fn = epic2RequireFn("fireclickdetector")
  local inst = epic2ResolvePath(path, "fireclickdetector")
  local okCall, err = false, nil
  if p.distance ~= nil or p.event ~= nil then
    okCall, err = pcall(fn, inst, tonumber(p.distance), p.event)
    if not okCall then okCall, err = pcall(fn, inst) end
  else
    okCall, err = pcall(fn, inst)
  end
  if not okCall then error("fireclickdetector failed: " .. tostringSafe(err), 0) end
  local out = { ok = true, fired = "fireclickdetector", path = path }
  local dist = tonumber(p.distance)
  if dist ~= nil then out.distance = dist end
  if type(p.event) == "string" then out.event = p.event end
  return out
end

HANDLERS.fireproximityprompt = function(payload)
  local p = payloadTable(payload)
  local path = epic2PathField(p, "fireproximityprompt")
  local fn = epic2RequireFn("fireproximityprompt")
  local inst = epic2ResolvePath(path, "fireproximityprompt")
  local okCall, err = pcall(fn, inst)
  if not okCall then error("fireproximityprompt failed: " .. tostringSafe(err), 0) end
  return { ok = true, fired = "fireproximityprompt", path = path }
end

HANDLERS.firetouchinterest = function(payload)
  local p = payloadTable(payload)
  if type(p.partPath) ~= "string" or trimString(p.partPath) == "" then
    error("firetouchinterest requires payload.partPath (non-empty string expected)", 0)
  end
  if type(p.targetPath) ~= "string" or trimString(p.targetPath) == "" then
    error("firetouchinterest requires payload.targetPath (non-empty string expected)", 0)
  end
  local fn = epic2RequireFn("firetouchinterest")
  local part = epic2ResolvePath(trimString(p.partPath), "firetouchinterest")
  local target = epic2ResolvePath(trimString(p.targetPath), "firetouchinterest")
  local okCall, err
  if p.toggle ~= nil then
    okCall, err = pcall(fn, part, target, p.toggle)
  else
    -- Catalog signature requires the toggle; omitted means touch-on (true).
    okCall, err = pcall(fn, part, target, true)
  end
  if not okCall then error("firetouchinterest failed: " .. tostringSafe(err), 0) end
  return { ok = true, fired = "firetouchinterest", path = trimString(p.partPath), partPath = trimString(p.partPath), targetPath = trimString(p.targetPath), toggle = p.toggle }
end

-- teleport_queue_write {code}: queue_on_teleport(code) per the catalog
-- signature; queueonteleport / syn.queue_on_teleport are the catalogued
-- aliases/probe spellings, tried in that order.
HANDLERS.teleport_queue_write = function(payload)
  local p = payloadTable(payload)
  local code = p.code
  if type(code) ~= "string" then
    error("missing payload field: code (string expected)", 0)
  end
  local fn, usedName = nil, nil
  for _, cand in ipairs({ "queue_on_teleport", "queueonteleport", "syn.queue_on_teleport" }) do
    local f = epic2Fn(cand)
    if f ~= nil then fn, usedName = f, cand break end
  end
  if fn == nil then
    error("missing capability: queue_on_teleport/queueonteleport/syn.queue_on_teleport (executor provides no teleport queue write)", 0)
  end
  local ok, err = pcall(fn, code)
  if not ok then error("teleport_queue_write via " .. usedName .. " failed: " .. tostringSafe(err), 0) end
  return { ok = true, queued = true, via = usedName, codeLength = #code }
end

-- clipboard_read / clipboard_write via the executor globals (native, or
-- the bridge-backed polyfills when the pack installed them). The polyfill
-- setters return (false, err) on failure; that two-value shape is a
-- failure even though pcall itself succeeded.
HANDLERS.clipboard_read = function(payload)
  local fn = epic2Fn("getclipboard")
  if fn == nil then error("missing capability: getclipboard", 0) end
  local ok, text, extra = pcall(fn)
  if not ok then error("getclipboard failed: " .. tostringSafe(text), 0) end
  if text == false then error("getclipboard failed: " .. tostringSafe(extra), 0) end
  if type(text) ~= "string" then
    error("getclipboard returned " .. typeofSafe(text) .. ", expected string", 0)
  end
  return { ok = true, text = text }
end

HANDLERS.clipboard_write = function(payload)
  local p = payloadTable(payload)
  local text = p.text
  if type(text) ~= "string" then
    error("missing payload field: text (string expected)", 0)
  end
  local fn = epic2Fn("setclipboard")
  if fn == nil then error("missing capability: setclipboard", 0) end
  local ok, first, extra = pcall(fn, text)
  if not ok then error("setclipboard failed: " .. tostringSafe(first), 0) end
  if first == false then error("setclipboard failed: " .. tostringSafe(extra), 0) end
  return { ok = true, written = true, textLength = #text }
end

-- crypt_op {op, args}: dispatch on the catalogued crypt signatures.
-- Fallback chains follow capabilities.json "fallback" fields (global
-- base64/lz4 names); the inline pure-Luau encoder is the last resort for
-- base64encode only, mirroring the catalog fallback text.
HANDLERS.crypt_op = function(payload)
  local p = payloadTable(payload)
  local args = type(p.args) == "table" and p.args or p
  -- Frozen shape is {op, args={...}}; flat {op, data, ...} also works.
  local opRaw = p.op or args.op
  if type(opRaw) ~= "string" or trimString(opRaw) == "" then
    error("missing payload field: op (non-empty string expected)", 0)
  end
  local op = string.gsub(string.lower(trimString(opRaw)), "^crypt%.", "")
  -- Nested args win; payload-level fields are the flat-shape fallback.
  local function fieldStr(...)
    for _, name in ipairs({ ... }) do
      local v = args[name]
      if v ~= nil then return v end
      v = p[name]
      if v ~= nil then return v end
    end
    return nil
  end
  local function needStr(label, ...)
    local v = fieldStr(...)
    if type(v) ~= "string" then
      error("crypt_op " .. op .. ": missing args." .. label .. " (string expected)", 0)
    end
    return v
  end
  local function needNum(label, ...)
    local v = tonumber(fieldStr(...))
    if v == nil then
      error("crypt_op " .. op .. ": missing args." .. label .. " (number expected)", 0)
    end
    return v
  end
  local function resolveChain(chain)
    for _, name in ipairs(chain) do
      local f = epic2Fn(name)
      if f ~= nil then return f, name end
    end
    return nil, nil
  end
  local function runChain(chain, ...)
    local fn, usedName = resolveChain(chain)
    if fn == nil then
      error("missing capability: " .. table.concat(chain, "/") .. " (for crypt_op " .. op .. ")", 0)
    end
    local res = packResults(pcall(fn, ...))
    if not res[1] then
      error("crypt_op " .. op .. " via " .. usedName .. " failed: " .. tostringSafe(res[2]), 0)
    end
    local out = { ok = true, op = op, via = usedName, result = res[2] }
    if res.n >= 3 then out.second = res[3] end
    return out
  end
  local function b64encodeInline(s)
    local alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
    local out = {}
    local n = #s
    local i = 1
    while i <= n do
      local a = string.byte(s, i)
      local b = string.byte(s, i + 1)
      local c = string.byte(s, i + 2)
      local x = a * 65536 + (b or 0) * 256 + (c or 0)
      local p1 = math.floor(x / 262144) % 64 + 1
      local p2 = math.floor(x / 4096) % 64 + 1
      table.insert(out, string.sub(alphabet, p1, p1))
      table.insert(out, string.sub(alphabet, p2, p2))
      if b == nil then
        table.insert(out, "==")
      else
        local p3 = math.floor(x / 64) % 64 + 1
        table.insert(out, string.sub(alphabet, p3, p3))
        if c == nil then
          table.insert(out, "=")
        else
          local p4 = x % 64 + 1
          table.insert(out, string.sub(alphabet, p4, p4))
        end
      end
      i = i + 3
    end
    return table.concat(out)
  end
  if op == "encrypt" then
    local data = needStr("data", "data", "text", "input")
    local key = needStr("key", "key")
    local out = runChain({ "crypt.encrypt" }, data, key, fieldStr("iv"), fieldStr("mode"))
    if out.second ~= nil then out.iv = out.second end
    out.ciphertext = out.result
    return out
  elseif op == "decrypt" then
    return runChain({ "crypt.decrypt" }, needStr("data", "data", "text", "input"), needStr("key", "key"), fieldStr("iv"), fieldStr("mode"))
  elseif op == "hash" then
    return runChain({ "crypt.hash" }, needStr("data", "data", "text", "input"), fieldStr("algorithm", "algo"))
  elseif op == "hmac" then
    return runChain({ "crypt.hmac" }, needStr("key", "key"), needStr("data", "data", "text", "input"), needStr("algorithm", "algorithm", "algo"))
  elseif op == "generatekey" then
    return runChain({ "crypt.generatekey" })
  elseif op == "generatebytes" then
    return runChain({ "crypt.generatebytes", "crypt.random" }, needNum("size", "size", "length"))
  elseif op == "random" then
    return runChain({ "crypt.random", "crypt.generatebytes" }, needNum("length", "length", "size"))
  elseif op == "base64encode" then
    local data = needStr("data", "data", "text", "input", "value")
    local fn = resolveChain({ "crypt.base64encode", "base64encode", "base64.encode" })
    if fn == nil then
      return { ok = true, op = op, via = "inline-pure-luau", result = b64encodeInline(data) }
    end
    return runChain({ "crypt.base64encode", "base64encode", "base64.encode" }, data)
  elseif op == "base64decode" then
    return runChain({ "crypt.base64decode", "base64decode", "base64.decode" }, needStr("data", "data", "text", "input", "value"))
  elseif op == "lz4compress" then
    return runChain({ "lz4compress", "crypt.lz4compress" }, needStr("data", "data", "text", "input"))
  elseif op == "lz4decompress" then
    return runChain({ "lz4decompress", "crypt.lz4decompress" }, needStr("data", "data", "text", "input"), tonumber(fieldStr("size")))
  end
  error("crypt_op: unknown op '" .. opRaw .. "' (known ops: encrypt, decrypt, hash, hmac, generatekey, generatebytes, random, base64encode, base64decode, lz4compress, lz4decompress)", 0)
end

-- Executor instance lists. The executor global wins when it answers with
-- a table (source=executor:<name>); otherwise the loader walks
-- descendants with the same class definitions as the polyfill tier-C
-- implementations (source=loader-descendants). discoverClampLimit is
-- local to the discover closure, so its [1, 500] clamp is mirrored here.
local function epic2ListLimit(p)
  local limit = math.floor(numField(p, "limit", 200))
  if limit ~= limit then limit = 200 end
  if limit < 1 then limit = 1 end
  if limit > 500 then limit = 500 end
  return limit
end

local function epic2InstanceList(kindName, p)
  if GAME == nil then
    error("missing capability: game (DataModel global not available)", 0)
  end
  local limit = epic2ListLimit(p)
  local offset = pagingOffset(p)
  local list, source = nil, nil
  local fn = epic2Fn(kindName)
  if fn ~= nil then
    local ok, res = pcall(fn)
    if ok and type(res) == "table" then
      list = {}
      for i = 1, #res do
        if isInstanceValue(res[i]) then list[#list + 1] = res[i] end
      end
      source = "executor:" .. kindName
    end
  end
  local listCapped = false
  if list == nil then
    local descs = getDescendantsList(GAME)
    list = {}
    if kindName == "getinstances" then
      list[#list + 1] = GAME
    end
    for i = 1, #descs do
      if #list >= EPIC2_LIST_CAP then listCapped = true break end
      local d = descs[i]
      local include = false
      if kindName == "getinstances" then
        include = true
      elseif kindName == "getloadedmodules" then
        include = instanceClass(d) == "ModuleScript"
      elseif kindName == "getrunnablescripts" then
        local cl = instanceClass(d)
        if cl == "ModuleScript" then
          include = true
        elseif cl == "LocalScript" then
          local okEn, en = pcall(function() return d.Enabled end)
          include = (not okEn) or en ~= false
        end
      end
      if include then list[#list + 1] = d end
    end
    source = "loader-descendants"
  end
  local total = #list
  local pageEnd = math.min(offset + limit, total)
  local items = {}
  for i = offset + 1, pageEnd do
    local inst = list[i]
    local cl = instanceClass(inst)
    items[#items + 1] = { name = instanceName(inst), class = cl, className = cl, path = instancePath(inst) }
  end
  local out = {
    ok = true, instances = items, items = items,
    count = #items, totalCount = total, total = total,
    limit = limit, offset = offset, truncated = pageEnd < total, source = source,
    -- totalCount/total describe the collected list; when the descendants
    -- cap fired they are NOT the full set size, said honestly here.
    totalExact = not listCapped,
  }
  if listCapped then
    out.truncated = true
    out.capped = true
    out.cap = EPIC2_LIST_CAP
  end
  return out
end

HANDLERS.getinstances = function(payload)
  return epic2InstanceList("getinstances", payloadTable(payload))
end

HANDLERS.getloadedmodules = function(payload)
  return epic2InstanceList("getloadedmodules", payloadTable(payload))
end

HANDLERS.getrunnablescripts = function(payload)
  return epic2InstanceList("getrunnablescripts", payloadTable(payload))
end

-- compareinstances {a, b} (instance paths): executor compareinstances
-- first; the cloneref identity fallback compares cloneref(a) == cloneref(b)
-- (a cloneref compares equal to its original, per the
-- probe.cloneref_compareinstances shape); plain == on the resolved
-- Instances is the last-resort identity test. source names the method.
HANDLERS.compareinstances = function(payload)
  local p = payloadTable(payload)
  local aPath = p.a
  if type(aPath) ~= "string" then aPath = p.pathA end
  local bPath = p.b
  if type(bPath) ~= "string" then bPath = p.pathB end
  if type(aPath) ~= "string" or trimString(aPath) == "" then
    error("compareinstances requires payload.a (instance path expected)", 0)
  end
  if type(bPath) ~= "string" or trimString(bPath) == "" then
    error("compareinstances requires payload.b (instance path expected)", 0)
  end
  aPath = trimString(aPath)
  bPath = trimString(bPath)
  local ia = epic2ResolvePath(aPath, "compareinstances")
  local ib = epic2ResolvePath(bPath, "compareinstances")
  local fn = epic2Fn("compareinstances")
  if fn ~= nil then
    local ok, res = pcall(fn, ia, ib)
    if not ok then error("compareinstances failed: " .. tostringSafe(res), 0) end
    if type(res) ~= "boolean" then
      error("compareinstances returned " .. typeofSafe(res) .. ", expected boolean", 0)
    end
    return { ok = true, equal = res, result = res, a = aPath, b = bPath, source = "compareinstances" }
  end
  local cloneFn = epic2Fn("cloneref")
  if cloneFn ~= nil then
    local okA, ca = pcall(cloneFn, ia)
    local okB, cb = pcall(cloneFn, ib)
    if okA and okB then
      local equal = (ca == cb)
      return { ok = true, equal = equal, result = equal, a = aPath, b = bPath, source = "cloneref-identity" }
    end
  end
  local equal = (ia == ib)
  return { ok = true, equal = equal, result = equal, a = aPath, b = bPath, source = "identity" }
end

-- identifyexecutor: runtime-resolved strings. identifyexecutor() returns
-- (name, version?) per the scan code; getexecutorname() is the one-value
-- alias. Both fields are filled from real runtime calls, never literals.
HANDLERS.identifyexecutor = function(payload)
  local name, version = nil, nil
  local idFn = epic2Fn("identifyexecutor")
  if idFn ~= nil then
    local ok, nm, ver = pcall(idFn)
    if ok and type(nm) == "string" and trimString(nm) ~= "" then
      name = nm
      if type(ver) == "string" and trimString(ver) ~= "" then version = ver end
    end
  end
  local execName = nil
  local gnFn = epic2Fn("getexecutorname")
  if gnFn ~= nil then
    local okGn, nmGn = pcall(gnFn)
    if okGn and type(nmGn) == "string" and trimString(nmGn) ~= "" then execName = nmGn end
  end
  if name == nil and execName == nil then
    return { ok = false, error = "missing capability: identifyexecutor/getexecutorname (neither returned an executor name)" }
  end
  if name == nil then name = execName end
  if execName == nil then execName = name end
  local out = { ok = true, identifyexecutor = name, getexecutorname = execName, executor = name }
  if version ~= nil then out.version = version end
  return out
end
end)()

----------------------------------------------------------------------
-- Poll loop: GET /poll -> enqueue -> re-poll. Thread-per-job.
-- The loop thread never runs a handler: each dequeued job runs in its own
-- thread (runJobThread) and POSTs its own /result exactly once, so a 10s
-- execute job never blocks the next poll, the console ring, or another job.
-- Transport errors back off 1s; the loop body is fully pcall-wrapped so a bad
-- job or a dead bridge can never crash it.
----------------------------------------------------------------------

-- One job, on its own thread: look up the handler, run it under pcall, build
-- the result from THIS job's console slice, POST it exactly once.
-- A worker-level crash after the handler returned still answers the bridge,
-- and the ticket.posted flag keeps a single job from posting twice.
local function dispatchJob(ticket)
  local kind = ticket.kind
  local payload = ticket.payload
  local handler = HANDLERS[kind]
  local startSeq = ticket.startSeq
  local ok, valueOrErr, logsOverride, errCode
  if handler == nil then
    ok, valueOrErr = false, "unsupported job kind: " .. tostringSafe(kind)
    errCode = "unsupported_job_kind"
  else
    local res = packResults(pcall(handler, payload))
    ok = res[1] == true
    valueOrErr = res[2]
    logsOverride = res[3]
    -- Handlers that return (error-table, logs) instead of throwing (execute)
    -- keep their captured print/warn on error too: convert the marker back
    -- to the wire shape {ok=false, error=...} with logs preserved below.
    if ok and type(valueOrErr) == "table" and valueOrErr.__robloxMcpError == true then
      ok = false
      valueOrErr = valueOrErr.error
    end
  end
  -- Job-scoped capture: entries tagged with this job's thread plus untagged
  -- entries since its dispatch seq (see collectJobLogs). Handlers that return
  -- their own logs (execute) win only when the scoped window came back empty.
  local logs = collectJobLogs(ticket.id, startSeq)
  if #logs == 0 and type(logsOverride) == "table" then logs = logsOverride end

  local result = { id = ticket.id, client_key = ticket.clientKey, ok = ok == true, logs = logs }
  if ok then
    local sv = serializeValue(valueOrErr, 0, {})
    if sv ~= nil then result.value = sv end
  else
    result.error = tostringSafe(valueOrErr)
    if errCode ~= nil then result.code = errCode end
  end

  -- Result delivery: the worker POSTs its own result (no shared buffer) and
  -- answers as the client_key captured when the job was received.
  if ticket.posted then return false end
  ticket.posted = true
  local okPost, errPost = pcall(httpPostJson, "/result", result)
  if not okPost then
    pcall(_origPrint, "[roblox-mcp] failed to POST /result for job "
      .. tostringSafe(ticket.id) .. ": " .. tostringSafe(errPost))
  end
  return okPost
end

-- Worker thread body: register the thread for print attribution, run the job,
-- then release the semaphore slot to the FIFO head.
runJobThread = function(ticket)
  local th = currentThreadRef()
  if th ~= nil then STATE.jobThreads[th] = ticket.id end
  local okRun, runErr = pcall(dispatchJob, ticket)
  if th ~= nil then STATE.jobThreads[th] = nil end
  if not okRun then
    -- Handler throws are already turned into results inside dispatchJob; this
    -- is the last-resort path (result build/serialization machinery threw).
    if ticket.posted ~= true then
      ticket.posted = true
      pcall(httpPostJson, "/result", {
        id = ticket.id,
        client_key = ticket.clientKey,
        ok = false,
        error = "loader worker crashed (session " .. tostringSafe(ticket.session)
          .. "): " .. tostringSafe(runErr),
        logs = {},
      })
    end
  end
  STATE.inflight = STATE.inflight - 1
  if STATE.inflight < 0 then STATE.inflight = 0 end
  pumpQueue()
end

local function pollLoop()
  -- Reconnect state (poll-loop region): capped exponential backoff with
  -- jitter on transport/server failures, a one-time 401 re-fetch hint, and a
  -- /capabilities re-POST after the first successful poll following a
  -- failure stretch (the bridge may have restarted and lost the session).
  local pollFailures = 0
  local auth401Logged = false
  local needsRecap = false
  local function pollBackoffWait()
    pollFailures = pollFailures + 1
    local exp = 2 ^ pollFailures
    if exp > 30 then exp = 30 end
    local jitter = 0
    local okJit, jit = pcall(function() return math.random() end)
    if okJit and type(jit) == "number" and jit == jit then jitter = jit end
    waitSeconds(math.min(30, exp + jitter))
  end
  while STATE.active do
    -- Fetch on a spawned thread with an abandon timeout: if the bridge
    -- process dies mid-request, some executors' native HTTP call can wedge
    -- forever (no Timeout field is set on request opts). Inline, that kills
    -- this loop permanently (zero further polls, silent disconnect). The
    -- abandoned thread stays wedged harmlessly; its box is never read again
    -- and the loop keeps polling. Bridge holds /poll only ~10s (POLL_MS),
    -- so 15s is a generous completion window.
    local okResp, respOrErr
    do
      local box = { done = false, ok = false, resp = nil }
      spawnThread(function()
        local okR, r = pcall(httpRequest, "GET", POLL_URL, nil, nil)
        box.ok = okR
        box.resp = r
        box.done = true
      end)
      local waited = 0
      while not box.done and STATE.active ~= false and waited < 15 do
        waitSeconds(0.25)
        waited = waited + 0.25
      end
      if box.done then
        okResp, respOrErr = box.ok, box.resp
      else
        okResp, respOrErr = false, "poll fetch abandoned after 15s (wedged HTTP call?); retrying"
      end
    end
    if not okResp then
      -- Transport error (includes "no HTTP function available"): capped
      -- exponential backoff with jitter; mark for a capabilities re-POST
      -- once a poll succeeds again.
      needsRecap = true
      local msg = tostringSafe(respOrErr)
      if string.find(msg, "no HTTP function available", 1, true) ~= nil
        and not STATE.httpMissingLogged then
        STATE.httpMissingLogged = true
        pcall(_origPrint, "[roblox-mcp] " .. msg)
      end
      pollBackoffWait()
    else
      local resp = respOrErr
      -- Round2 protocol check: bridge may echo X-Roblox-Mcp-Protocol on poll.
      -- Mismatch vs "2" warns ONCE per STATE and flags protocolStale (also
      -- surfaced additively in scanAndPost report raw.protocolStale).
      if type(resp) == "table" and type(resp.Headers) == "table" then
        -- Case-insensitive lookup (executors vary header casing and may wrap
        -- values in arrays); never assume one exact spelling.
        local srvProto = headerGet(resp.Headers, "X-Roblox-Mcp-Protocol")
        if srvProto ~= nil and srvProto ~= PROTOCOL_VERSION then
          STATE.protocolServerVersion = srvProto
          if not STATE.protocolStale then
            STATE.protocolStale = true
          end
          if not STATE.protocolWarned then
            STATE.protocolWarned = true
            local warnMsg = "[roblox-mcp] protocol version mismatch: loader PROTOCOL_VERSION="
              .. PROTOCOL_VERSION .. " bridge=" .. srvProto .. " (stale; reload loader/bridge)"
            pcall(_origPrint, warnMsg)
            pcall(function() appendConsole("warn", warnMsg) end)
          end
          -- Self-update gate: only a STRICTLY NEWER numeric bridge version
          -- fetches /loader.lua (never downgrade when the bridge is older;
          -- equal never reaches here). One-shot PER VERSION: the getgenv
          -- flag stores the last attempted server version string (set
          -- BEFORE the fetch so failures never retry that version), and
          -- survives takeover reloads that create a fresh STATE. A later,
          -- even newer bridge version may still update. (Legacy boolean
          -- true from older loaders is treated as "attempted unknown
          -- version": only an exact string match blocks.)
          local srvNum = parseProtocolInt(srvProto)
          local loaderNum = parseProtocolInt(PROTOCOL_VERSION)
          local bridgeNewer = srvNum ~= nil and loaderNum ~= nil and srvNum > loaderNum
          local attemptedSrv = safeIndex(GENv, SELFUPDATE_FLAG_KEY)
          if attemptedSrv == nil then attemptedSrv = safeIndex(_G, SELFUPDATE_FLAG_KEY) end
          if bridgeNewer and STATE.active and STATE.pollRunning
            and attemptedSrv ~= srvProto then
            STATE.protocolUpdateAttempted = true
            setGlobalValue(SELFUPDATE_FLAG_KEY, srvProto)
            pcall(function()
              appendConsole("info", "[roblox-mcp] bridge protocol " .. srvProto
                .. " is newer than loader " .. PROTOCOL_VERSION
                .. "; fetching /loader.lua (one-shot self-update)")
            end)
            -- Fetch + run on a spawned thread so the poll loop is never
            -- blocked; the updated chunk's takeover deactivates this STATE
            -- (active=false, pollRunning=false), which ends this old loop.
            spawnThread(function()
              local okUpd, updErr = pcall(function()
                local upResp = httpRequest("GET", BRIDGE_BASE .. "/loader.lua", nil, nil)
                if type(upResp) ~= "table" or upResp.Status ~= 200 then
                  error("status " .. tostringSafe(type(upResp) == "table" and upResp.Status or nil), 0)
                end
                if type(upResp.Body) ~= "string" or trimString(upResp.Body) == "" then
                  error("empty body", 0)
                end
                local loadstringFn = requireFunction("loadstring")
                local chunk, loadErr = loadstringFn(upResp.Body)
                if not isFunctionValue(chunk) then
                  error("compile failed: " .. tostringSafe(loadErr), 0)
                end
                local okRun, runErr = pcall(chunk)
                if not okRun then
                  error("run failed: " .. tostringSafe(runErr), 0)
                end
                return true
              end)
              if okUpd then
                pcall(function()
                  appendConsole("info", "[roblox-mcp] loader self-update applied")
                end)
              else
                local failMsg = "[roblox-mcp] loader self-update failed (will not retry this session): "
                  .. tostringSafe(updErr)
                pcall(_origPrint, failMsg)
                pcall(function() appendConsole("warn", failMsg) end)
              end
            end)
          end
        end
        -- Loader-version bridge check (sibling of the protocol check above;
        -- evaluated once on the first poll carrying the header; missing or
        -- malformed header = silent, advisory only, never blocks the poll).
        local srvLoader = headerGet(resp.Headers, "X-Roblox-Mcp-Loader-Version")
        if srvLoader ~= nil and STATE.loaderVersionBridgeVerdict == nil then
          local cmp = compareLoaderVersions(srvLoader, LOADER_VERSION)
          if cmp ~= nil then
            STATE.loaderVersionBridgeVerdict = cmp > 0 and "newer" or (cmp < 0 and "older" or "equal")
            if cmp > 0 then
              announceLoaderVersion("[roblox-mcp] New loader version available: you are running loader "
                .. LOADER_VERSION .. ", this server serves loader " .. srvLoader
                .. ". Your session keeps working; re-paste the bootstrapper one-liner (or rerun START.bat to copy it): loadstring(game:HttpGet(\"https://raw.githubusercontent.com/Code-Leafy/Roblox-MCP/main/roblox/bootstrapper.lua\"))()"
                .. " Releases: https://github.com/Code-Leafy/Roblox-MCP/releases")
            elseif cmp < 0 then
              announceLoaderVersion("[roblox-mcp] Loader " .. LOADER_VERSION
                .. " is newer than the loader this server serves (" .. srvLoader
                .. "); restart the server (STOP.bat, then START.bat) or update it (git pull + npm run build)"
                .. " - protocol unchanged, session keeps working.")
            end
          end
        end
      end
      -- Reconnect bookkeeping: a successful poll after a failure stretch
      -- resets the backoff and re-POSTs /capabilities (fresh session on a
      -- restarted bridge). A 401 means our token is missing/stale (raw
      -- pasted loader): log the re-fetch hint ONCE, then back off.
      if type(resp) == "table" and (resp.Status == 200 or resp.Status == 204) then
        pollFailures = 0
        if needsRecap then
          needsRecap = false
          pcall(scanAndPost)
        end
      end
      if type(resp) == "table" and resp.Status == 200
        and type(resp.Body) == "string" and trimString(resp.Body) ~= "" then
        local okDec, job = pcall(jsonDecode, resp.Body)
        if okDec and type(job) == "table" and job.id ~= nil and job.kind ~= nil then
          -- Enqueue only, then re-poll immediately: the dispatcher stays one
          -- HTTP round trip from the wire. While all MAX_INFLIGHT slots are
          -- busy the job waits in the FIFO in arrival order - the bridge's
          -- 30s job timeout is the backpressure, and queued jobs still run in
          -- order once a slot frees (never dropped, never reordered).
          local okEnq, enqErr = pcall(enqueueJob, job)
          if not okEnq then
            pcall(_origPrint, "[roblox-mcp] job enqueue failed: " .. tostringSafe(enqErr))
          end
        else
          waitSeconds(0.25)
        end
      elseif type(resp) == "table" and resp.Status == 204 then
        -- Long-poll expired with no job (bridge POLL_MS): re-poll right away.
        waitSeconds(0.05)
      elseif type(resp) == "table" and resp.Status == 200 then
        waitSeconds(0.25) -- no job right now; avoid hammering the bridge
      elseif type(resp) == "table" and resp.Status == 401 then
        -- Fail closed: missing/stale token. Hint once per poll-loop run.
        needsRecap = true
        if not auth401Logged then
          auth401Logged = true
          local hint401 = "[roblox-mcp] bridge returned 401 (unauthorized); re-fetch the loader from "
            .. BRIDGE_BASE .. "/loader.lua (GET /loader.lua) and execute the served copy so the "
            .. "bridge token is substituted for __ROBLOX_MCP_BRIDGE_TOKEN__; the raw loader.lua on disk will keep failing closed"
          pcall(_origPrint, hint401)
          pcall(function() appendConsole("warn", hint401) end)
        end
        pollBackoffWait()
      else
        -- Non-200/204/401: treat as transport/server error, back off.
        needsRecap = true
        pollBackoffWait()
      end
    end
  end
  -- Loop exit (shutdown job or reload takeover): stop pumping and drop jobs
  -- that never started. Queued jobs are NOT answered - see discardQueuedJobs.
  -- A-C1/B7: pollRunning must not outlive the loop that owned it.
  STATE.pollRunning = false
  STATE.draining = true
  discardQueuedJobs("poll loop stopped")
end

----------------------------------------------------------------------
-- Bootstrap (wrapped in pcall at the bottom; failures are logged).
----------------------------------------------------------------------

-- Fetch + run the pure-Luau polyfill pack from the bridge. pcall-isolated:
-- any failure (404/offline/no loadstring/compile/run error) warns via
-- appendConsole only and never breaks the poll loop (already spawned).
-- Uses the existing httpRequest helper (GET, no body; it omits Headers
-- entirely when empty) -- never a raw request with Headers={}.
local function loadPolyfills()
  if STATE.polyfillsLoaded then return end
  STATE.polyfillsLoaded = true
  local ok, err = pcall(function()
    local resp = httpRequest("GET", BRIDGE_BASE .. "/polyfills.lua", nil, nil)
    if type(resp) ~= "table" or resp.Status ~= 200 then
      appendConsole("warn", "[roblox-mcp] polyfills fetch failed: status " .. tostringSafe(type(resp) == "table" and resp.Status or nil))
      return
    end
    if type(resp.Body) ~= "string" or trimString(resp.Body) == "" then
      appendConsole("warn", "[roblox-mcp] polyfills fetch failed: empty body")
      return
    end
    local loadstringFn = requireFunction("loadstring")
    local fn, loadErr = loadstringFn(resp.Body)
    if not isFunctionValue(fn) then
      appendConsole("warn", "[roblox-mcp] polyfills compile failed: " .. tostringSafe(loadErr))
      return
    end
    local okRun, installed = pcall(fn)
    if not okRun then
      appendConsole("warn", "[roblox-mcp] polyfills run failed: " .. tostringSafe(installed))
      return
    end
    local tracking = safeIndex(GENv, "__ROBLOX_MCP_POLYFILLS__")
    if type(tracking) ~= "table" and type(installed) == "table" then tracking = installed end
    local count = 0
    if type(tracking) == "table" then
      for _k, _v in pairs(tracking) do count = count + 1 end
    end
    appendConsole("info", "[roblox-mcp] polyfills installed: " .. tostring(count))
  end)
  if not ok then
    pcall(function()
      appendConsole("warn", "[roblox-mcp] polyfills bootstrap failed: " .. tostringSafe(err))
    end)
  end
end

local function bootstrap()
  installConsoleOverrides()

  local okLog = pcall(function()
    appendConsole("info", "loader loaded")
  end)
  if not okLog then
    pcall(_origPrint, "[roblox-mcp] loader loaded (console POST /log unavailable)")
  end

  local _attribution = table.concat({ "Roblox-MCP by Code-", "Leafy (MIT) - https://github.com/Code-", "Leafy/Roblox-MCP" })
  pcall(function() appendConsole("info", _attribution) end)

  -- Visible banner in the game/executor output (F9 console + executor log).
  pcall(_origPrint, "[roblox-mcp] ===== MCP LIVE =====")
  pcall(_origPrint, "[roblox-mcp] " .. _attribution)
  pcall(_origPrint, "[roblox-mcp] Executor: " .. tostringSafe(CLIENT_KEY) .. " - your AI tools go live once the scan completes.")
  pcall(_origPrint, "[roblox-mcp] Paste the prompt from START.bat into your AI chat to use this MCP.")
  pcall(_origPrint, "[roblox-mcp] Rejoining a new game? Paste the loader again.")

  local okScan, scanErr = pcall(scanAndPost)
  if not okScan then
    pcall(_origPrint, "[roblox-mcp] capability scan failed: " .. tostringSafe(scanErr))
  end

  -- Best-effort shadow install (teleport queue mirror); never blocks boot.
  pcall(installTeleportQueueShadow)

  if not STATE.pollRunning then
    STATE.pollRunning = true
    spawnThread(pollLoop)
  end

  pcall(loadPolyfills)

  pcall(function() spawnThread(checkGithubLoaderVersion) end)
  return STATE
end

local okBoot, bootResult = pcall(bootstrap)
if not okBoot then
  local msg = "[roblox-mcp] loader bootstrap failed: " .. tostringSafe(bootResult)
  pcall(_origPrint, msg)
  pcall(function()
    httpPostJson("/log", { level = "error", message = msg, time = osDateISO(), client_key = CLIENT_KEY })
  end)
end

return STATE
