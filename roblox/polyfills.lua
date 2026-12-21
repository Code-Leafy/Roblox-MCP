--[[
  roblox-mcp pure-Luau polyfill pack (standalone)

  Copyright (c) 2026 Code-Leafy. MIT License.
  Project: https://github.com/Code-Leafy/Roblox-MCP

  PURPOSE
    Standalone, scan-gated polyfills for the tier A (pure-Luau) and tier C
    (standard Roblox API) items from research/unc-proof.json. A later loader
    bootstrap will fetch + run this chunk; this file does NOT touch the loader,
    has no bridge URL, no /poll loop, and no HTTP code of its own.

  INSTALL CONTRACT
    * Environment resolves pcall-safe: existing getgenv() -> shared -> _G -> {}.
      Each installed global/namespace member is written to every resolved env
      table that does not already define it.
    * ONLY IF MISSING: every installer first checks
      type(getValue("<name>")) == "nil"; native implementations are never
      overwritten.
    * EVERY installer body is pcall-isolated via tryInstall(name, fn): one
      failing install records a skip reason and never blocks the others.
    * Installed names are tracked in GENv.__ROBLOX_MCP_POLYFILLS__ = {name=true}
      (merged with a previous run's record) and returned at chunk end.
      Names that could not be provided (missing precondition, bridge/D-tier,
      request absent, etc.) are recorded with reasons in
      GENv.__ROBLOX_MCP_POLYFILLS_SKIPPED__.
    * Luau 5.1-compatible syntax; bit32 is guarded with `local bit32 = bit32`.
      If bit32 is missing, base64/crypt installers skip with a recorded reason.

  WHAT IS PROVIDED (tier A / C assigned by unc-proof)
    A: getgenv getrenv isreadonly identifyexecutor (+ getexecutorname alias)
       base64encode base64decode lz4compress lz4decompress islclosure iscclosure
       rconsoleclear/create/destroy/input/print/settitle (+ UNC console aliases)
       crypt.base64encode crypt.base64decode crypt.hash crypt.generatebytes
       crypt.generatekey Drawing (shell) Drawing.Fonts WebSocket (shell table)
    C: getscripts getrunningscripts getloadedmodules getinstances isrbxactive
       (+ isgameactive alias) getrunnablescripts
       mouse1click mouse1press mouse1release mouse2click mouse2press mouse2release
       mousemoveabs mousemoverel mousescroll
       syn.request (catalog-only alias; installed ONLY when global `request` exists)
    Input companions (catalog-only, same VIM approach): keypress keyrelease keyclick.

  SCAN PARITY NOTE
    The loader's capability scan probes all 121 unc-proof names (incl. dotted
    namespace members such as Drawing.new, WebSocket.connect, syn.request,
    crypt.hash) plus legacy extras. Everything installed here is a real
    global/table in the executor env, so a later scan reports the shells
    honestly: Drawing (table), Drawing.Fonts (table), WebSocket (table),
    syn.request (only when global `request` exists). Drawing.new is the
    erroring stub, so its typeof becomes "function" only after this pack
    installs it and a call-time probe still fails - never a fake renderer.
    Installer guards (only-if-missing, tryInstall isolation, skipped table)
    are unchanged by scan parity.

  HONEST LIMITS (do not pretend these are full native semantics)
    * crypt.hash supports ONLY "fnv1a" (32-bit, offset basis 2166136261, prime
      16777619) and "djb2" (32-bit, seed 5381), 8-char uppercase hex. MD5/SHA/
      SHA-3 are NOT implemented and are NOT faked; unsupported algorithms error.
      Both arg orders are accepted: hash(data, "fnv1a") and hash("fnv1a", data).
    * crypt.encrypt / crypt.decrypt (tier A in research, heavy AES-256 + modes)
      are intentionally NOT implemented here: no runtime verification is
      available for a pure-Luau AES port, and research recommends the host
      bridge crypto endpoint for correctness. They are recorded as skipped.
    * crypt.generatebytes / crypt.generatekey use Luau Random.new() / math.random
      (NOT a CSPRNG). Base64 length/format matches UNC; real secrets should use
      the host bridge.
    * lz4compress/lz4decompress implement the raw LZ4 block format (no frame
      header or size prefix). Decoder bounds-checks offsets/lengths and caps
      output to guard against decompression bombs.
    * base64 is strict standard alphabet + '=' padding; invalid input errors.
      Known vector: base64encode("test") == "dGVzdA==" and
      base64decode("dGVzdA==") == "test".
    * islclosure/iscclosure rely on debug.info(f, "s") == "[C]" per the Luau
      function-debug-info RFC. Lua-level wrapper replacements (there is no pure
      implementation of native C closures here) still report as Lua closures.
    * getrenv captures getfenv(0) (best-effort alternate via getfenv(print)).
      In a plain script with no executor/game env split it may equal getgenv();
      the legacy _G ~= getrenv()._G assumption needs that separation.
    * isrbxactive tracks UserInputService WindowFocused/WindowFocusReleased
      events (starts false); it is an approximation, not OS foreground identity.
    * getscripts/getrunningscripts/getloadedmodules/getinstances/
      getrunnablescripts use DataModel GetDescendants() with result caps. They
      cannot see nil-parented or destroyed instances, CoreScripts, true running
      thread state, or required-vs-unrequired module cache state.
    * Input wrappers (mouse*/key*) install wrappers only. At call time they
      resolve VirtualInputManager via game:GetService inside pcall and pcall the
      VIM method, returning true on success or false, errString when security
      blocks it. Any fallback/OS SendInput belongs to the host bridge (tier B).
    * rconsole* is a virtual in-memory console (state table); no OS console
      window, no blocking stdin. rconsoleinput drains a queue or returns "".
    * Tier B items still NOT faked (WebSocket.connect, messagebox,
      queue_on_teleport, dofile/loadfile, getcustomasset) are recorded as
      skipped with reasons when missing. Clipboard (setclipboard/
      getclipboard + aliases) is bridge-backed via /clipboard, the
      filesystem (readfile/writefile/appendfile/listfiles/isfile/isfolder/
      makefolder/delfile/delfolder) via /fs/*, and request via /proxy/http,
      each only when the native global is missing and an executor HTTP
      global is present at call time.
    * Tier D items (runtime compilation, native hooking, GC/registry/bytecode/
      raw metatable/thread identity access, nil-parented instance registry,
      native Drawing renderer, etc.) are NOT stubbed. Drawing.new, when
      installed on a missing Drawing table, is an honest erroring stub so the
      shell never looks like a working renderer.
    * Table helpers (table.find etc.) are NOT assigned by unc-proof; Roblox Luau
      stdlib already provides them, so nothing is added or overridden.
]]

----------------------------------------------------------------------
-- Safe helpers (pcall everywhere; this chunk must never hard-crash)
----------------------------------------------------------------------

local function safeIndex(t, key)
  if t == nil then return nil end
  local ok, v = pcall(function() return t[key] end)
  if ok then return v end
  return nil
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

local function trimString(s)
  if type(s) ~= "string" then return "" end
  local a = string.gsub(s, "^%s+", "")
  a = string.gsub(a, "%s+$", "")
  return a
end

----------------------------------------------------------------------
-- Environment resolution: getgenv() -> shared -> _G -> {}
-- (pcall-safe each; mirrors roblox/loader.lua conventions)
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

local function collectEnvs()
  local list = {}
  local seen = {}
  local function add(t)
    if type(t) == "table" and not seen[t] then
      seen[t] = true
      table.insert(list, t)
    end
  end
  add(GENv)
  add(_G)
  add(SHARED)
  return list
end

local ENVS = collectEnvs()

local GAME = nil
do
  local ok, g = pcall(function() return game end)
  if ok and g ~= nil then GAME = g end
  if GAME == nil then
    GAME = safeIndex(GENv, "game")
    if GAME == nil then GAME = safeIndex(_G, "game") end
  end
end

local function resolveGame()
  if GAME ~= nil then return GAME end
  local ok, g = pcall(function() return game end)
  if ok and g ~= nil then GAME = g end
  return GAME
end

local function getServiceSafe(name)
  local g = resolveGame()
  if g == nil then return nil, "game DataModel unavailable" end
  local ok, svc = pcall(function() return g:GetService(name) end)
  if ok and svc ~= nil then return svc end
  return nil, "GetService(" .. tostringSafe(name) .. ") failed: " .. tostringSafe(svc)
end

-- bit32 library guard. If missing, base64/crypt installers skip with reason.
local bit32 = bit32
if type(bit32) ~= "table" then bit32 = nil end
local BIT32_MISSING_REASON = "bit32 library unavailable; skipped pure bit32 implementation"

-- Optional table.isfrozen / debug.info availability flags (checked at install).
local TABLE_LIB = table
local DEBUG_LIB = debug

----------------------------------------------------------------------
-- Tracking: installed / skipped (reasons)
----------------------------------------------------------------------

local INSTALLED = {}
do
  local prev = safeIndex(GENv, "__ROBLOX_MCP_POLYFILLS__")
  if type(prev) == "table" then
    for k, v in pairs(prev) do
      if type(k) == "string" and v == true then INSTALLED[k] = true end
    end
  end
end

local SKIPPED = {}

local function recordSkip(name, reason)
  if SKIPPED[name] == nil then
    SKIPPED[name] = tostringSafe(reason)
  end
end

local function markInstalled(name)
  INSTALLED[name] = true
end

-- Unique env tables list (GENv first) is ENVS.
local function getValue(path)
  if type(path) ~= "string" then return nil end
  local dot = string.find(path, ".", 1, true)
  if dot == nil then
    for i = 1, #ENVS do
      local v = safeIndex(ENVS[i], path)
      if v ~= nil then return v end
    end
    return nil
  end
  local head = string.sub(path, 1, dot - 1)
  local tail = string.sub(path, dot + 1)
  for i = 1, #ENVS do
    local headVal = safeIndex(ENVS[i], head)
    if type(headVal) == "table" then
      local v = safeIndex(headVal, tail)
      if v ~= nil then return v end
    end
  end
  return nil
end

local function setGlobalValue(name, value)
  local anyOk = false
  for i = 1, #ENVS do
    local env = ENVS[i]
    local cur = safeIndex(env, name)
    if cur == nil then
      local ok = pcall(function() env[name] = value end)
      if ok then anyOk = true end
    end
  end
  return anyOk
end

local function setPathValue(path, value)
  local dot = string.find(path, ".", 1, true)
  if dot == nil then return false end
  local head = string.sub(path, 1, dot - 1)
  local tail = string.sub(path, dot + 1)

  local targets = {}
  local seen = {}
  local firstTarget = nil
  for i = 1, #ENVS do
    local hv = safeIndex(ENVS[i], head)
    if type(hv) == "table" then
      if not seen[hv] then
        seen[hv] = true
        table.insert(targets, hv)
      end
      if firstTarget == nil then firstTarget = hv end
    end
  end

  if firstTarget == nil then
    firstTarget = {}
    for i = 1, #ENVS do
      local env = ENVS[i]
      local cur = safeIndex(env, head)
      if cur == nil then
        pcall(function() env[head] = firstTarget end)
      end
    end
    targets = { firstTarget }
  else
    -- Mirror the namespace table into envs that do not define it yet so bare
    -- namespace lookups work everywhere (only fills nil slots).
    for i = 1, #ENVS do
      local env = ENVS[i]
      local cur = safeIndex(env, head)
      if cur == nil then
        pcall(function() env[head] = firstTarget end)
      end
    end
  end

  local any = false
  for i = 1, #targets do
    local ok = pcall(function() targets[i][tail] = value end)
    if ok then any = true end
  end
  return any
end

local function assignGlobal(name, value)
  local wrote = setGlobalValue(name, value)
  if wrote and getValue(name) ~= nil then
    markInstalled(name)
  else
    recordSkip(name, "install failed: no writable global slot")
  end
end

local function assignPath(path, value)
  local wrote = setPathValue(path, value)
  if wrote and getValue(path) ~= nil then
    markInstalled(path)
  else
    recordSkip(path, "install failed: namespace not writable")
  end
end

-- pcall-isolated installer: one failing install never blocks the rest.
local function tryInstall(name, fn)
  local ok, err = pcall(fn)
  if not ok then
    recordSkip(name, "install error: " .. tostringSafe(err))
  end
  return ok
end

local function resolveOr(name, fallback)
  local existing = getValue(name)
  if isFunctionValue(existing) then return existing end
  return fallback
end

----------------------------------------------------------------------
-- Base64 (pure bit32; strict standard alphabet + '=' padding)
----------------------------------------------------------------------

local B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

local B64_REV = nil
local function getBase64Reverse()
  if B64_REV ~= nil then return B64_REV end
  local rev = {}
  for i = 1, #B64_ALPHABET do
    rev[string.sub(B64_ALPHABET, i, i)] = i - 1
  end
  B64_REV = rev
  return rev
end

local function base64EncodeImpl(input)
  if type(input) ~= "string" then
    error("base64encode expects a string, got " .. type(input), 0)
  end
  if bit32 == nil then error("base64encode unavailable: bit32 missing", 0) end
  local n = #input
  if n == 0 then return "" end
  local out = {}
  local function charAt(code)
    return string.sub(B64_ALPHABET, code + 1, code + 1)
  end
  local i = 1
  while i <= n do
    local b1 = string.byte(input, i)
    local b2 = string.byte(input, i + 1)
    local b3 = string.byte(input, i + 2)
    local c1 = bit32.rshift(b1, 2)
    local c2 = bit32.bor(bit32.lshift(bit32.band(b1, 3), 4), bit32.rshift(b2 or 0, 4))
    table.insert(out, charAt(c1))
    table.insert(out, charAt(c2))
    if b2 == nil then
      table.insert(out, "=")
      table.insert(out, "=")
    else
      local c3 = bit32.bor(bit32.lshift(bit32.band(b2, 15), 2), bit32.rshift(b3 or 0, 6))
      table.insert(out, charAt(c3))
      if b3 == nil then
        table.insert(out, "=")
      else
        table.insert(out, charAt(bit32.band(b3, 63)))
      end
    end
    i = i + 3
  end
  return table.concat(out)
end

local function base64DecodeImpl(input)
  if type(input) ~= "string" then
    error("base64decode expects a string, got " .. type(input), 0)
  end
  if bit32 == nil then error("base64decode unavailable: bit32 missing", 0) end
  local n = #input
  if n == 0 then return "" end
  if n % 4 ~= 0 then
    error("base64decode: invalid input length " .. tostring(n) .. " (expected multiple of 4)", 0)
  end
  local rev = getBase64Reverse()
  local out = {}
  local g = 1
  while g <= n do
    local ch1 = string.sub(input, g, g)
    local ch2 = string.sub(input, g + 1, g + 1)
    local ch3 = string.sub(input, g + 2, g + 2)
    local ch4 = string.sub(input, g + 3, g + 3)
    local isLast = (g + 3 == n)
    local v1 = rev[ch1]
    local v2 = rev[ch2]
    if v1 == nil then error("base64decode: invalid character '" .. ch1 .. "' at " .. tostring(g), 0) end
    if v2 == nil then error("base64decode: invalid character '" .. ch2 .. "' at " .. tostring(g + 1), 0) end
    local v3, v4, pad = 0, 0, 0
    if ch3 == "=" then
      if not isLast or ch4 ~= "=" then
        error("base64decode: invalid padding at " .. tostring(g), 0)
      end
      pad = 2
    elseif ch4 == "=" then
      if not isLast then
        error("base64decode: invalid padding at " .. tostring(g + 3), 0)
      end
      local rv3 = rev[ch3]
      if rv3 == nil then error("base64decode: invalid character '" .. ch3 .. "' at " .. tostring(g + 2), 0) end
      v3 = rv3
      pad = 1
    else
      local rv3 = rev[ch3]
      local rv4 = rev[ch4]
      if rv3 == nil then error("base64decode: invalid character '" .. ch3 .. "' at " .. tostring(g + 2), 0) end
      if rv4 == nil then error("base64decode: invalid character '" .. ch4 .. "' at " .. tostring(g + 3), 0) end
      v3 = rv3
      v4 = rv4
    end
    local b1 = bit32.bor(bit32.lshift(v1, 2), bit32.rshift(v2, 4))
    table.insert(out, string.char(b1))
    if pad < 2 then
      local b2 = bit32.bor(bit32.lshift(bit32.band(v2, 15), 4), bit32.rshift(v3, 2))
      table.insert(out, string.char(b2))
    end
    if pad < 1 then
      local b3 = bit32.bor(bit32.lshift(bit32.band(v3, 3), 6), v4)
      table.insert(out, string.char(b3))
    end
    g = g + 4
  end
  return table.concat(out)
end

----------------------------------------------------------------------
-- LZ4 raw block format (no frame header/size prefix; pure arithmetic)
----------------------------------------------------------------------

local LZ4_MINMATCH = 4
local LZ4_LASTLITERALS = 5
local LZ4_MFLIMIT = 12
local LZ4_MAX_OUTPUT = 32 * 1024 * 1024

local function lz4WriteLenBytes(op, value)
  -- Caller passes value already reduced by the token nibble (>= 0).
  local rem = value
  while rem >= 255 do
    table.insert(op, "\255")
    rem = rem - 255
  end
  table.insert(op, string.char(rem))
end

local function lz4EmitSequence(op, input, litStart, litEnd, offset, matchLen)
  -- litStart / litEnd are 0-based with litEnd exclusive.
  local litLen = litEnd - litStart
  local litCode = litLen
  if litCode > 15 then litCode = 15 end
  local mlCode = 0
  if offset ~= nil then
    local ml = matchLen - LZ4_MINMATCH
    if ml > 15 then ml = 15 end
    mlCode = ml
  end
  table.insert(op, string.char(litCode * 16 + mlCode))
  if litLen >= 15 then
    lz4WriteLenBytes(op, litLen - 15)
  end
  if litLen > 0 then
    table.insert(op, string.sub(input, litStart + 1, litEnd))
  end
  if offset ~= nil then
    table.insert(op, string.char(offset % 256, math.floor(offset / 256)))
    if matchLen - LZ4_MINMATCH >= 15 then
      lz4WriteLenBytes(op, (matchLen - LZ4_MINMATCH) - 15)
    end
  end
end

local function lz4CompressImpl(input)
  if type(input) ~= "string" then
    error("lz4compress expects a string, got " .. type(input), 0)
  end
  local n = #input
  local op = {}
  if n == 0 then return "\0" end
  if n < LZ4_MFLIMIT then
    lz4EmitSequence(op, input, 0, n, nil, 0)
    return table.concat(op)
  end

  local anchor = 0
  local pos = 0
  local maxMatchStart = n - LZ4_MFLIMIT
  local matchLimit = n - LZ4_LASTLITERALS -- matches end (exclusive) at or before this
  local hashTable = {}

  while pos <= maxMatchStart do
    local b0, b1, b2, b3 = string.byte(input, pos + 1, pos + 4)
    local h = (b0 * 4099 + b1 * 17 + b2 * 131 + b3) % 4096
    local cand = hashTable[h]
    hashTable[h] = pos
    local matched = false
    if cand ~= nil and pos - cand <= 65535 then
      local c0, c1, c2, c3 = string.byte(input, cand + 1, cand + 4)
      if b0 == c0 and b1 == c1 and b2 == c2 and b3 == c3 then
        local len = LZ4_MINMATCH
        while pos + len < matchLimit do
          local a = string.byte(input, pos + len + 1)
          local b = string.byte(input, cand + len + 1)
          if a == nil or b == nil or a ~= b then break end
          len = len + 1
        end
        lz4EmitSequence(op, input, anchor, pos, pos - cand, len)
        pos = pos + len
        anchor = pos
        matched = true
      end
    end
    if not matched then
      pos = pos + 1
    end
  end

  -- Final sequence: literals only (last 5 bytes are always literals).
  lz4EmitSequence(op, input, anchor, n, nil, 0)
  return table.concat(op)
end

local function lz4DecompressImpl(input, maxOutput)
  if type(input) ~= "string" then
    error("lz4decompress expects a string, got " .. type(input), 0)
  end
  local limit = tonumber(maxOutput)
  if limit == nil or limit < 1 then limit = LZ4_MAX_OUTPUT end
  local n = #input
  if n == 0 then return "" end
  local bytes = {}
  local outLen = 0
  local ip = 1
  while ip <= n do
    local token = string.byte(input, ip)
    ip = ip + 1
    local litLen = math.floor(token / 16)
    if litLen == 15 then
      while true do
        if ip > n then error("lz4decompress: truncated literal length", 0) end
        local b = string.byte(input, ip)
        ip = ip + 1
        litLen = litLen + b
        if b ~= 255 then break end
      end
    end
    if ip + litLen - 1 > n then
      error("lz4decompress: literal run past end of input", 0)
    end
    if outLen + litLen > limit then
      error("lz4decompress: output limit exceeded (" .. tostring(limit) .. " bytes)", 0)
    end
    local litStart = ip
    for k = 0, litLen - 1 do
      bytes[outLen + k + 1] = string.sub(input, litStart + k, litStart + k)
    end
    ip = ip + litLen
    outLen = outLen + litLen
    if ip > n then break end

    -- Match: 2-byte little-endian offset, then match length extras.
    if ip + 1 > n then error("lz4decompress: truncated match offset", 0) end
    local lo = string.byte(input, ip)
    local hi = string.byte(input, ip + 1)
    ip = ip + 2
    local offset = lo + hi * 256
    if offset == 0 then
      error("lz4decompress: zero match offset at input byte " .. tostring(ip - 2), 0)
    end
    if offset > outLen then
      error("lz4decompress: match offset " .. tostring(offset) .. " out of range", 0)
    end
    local mlCode = token % 16
    local matchLen = mlCode + LZ4_MINMATCH
    if mlCode == 15 then
      while true do
        if ip > n then error("lz4decompress: truncated match length", 0) end
        local b = string.byte(input, ip)
        ip = ip + 1
        matchLen = matchLen + b
        if b ~= 255 then break end
      end
    end
    if outLen + matchLen > limit then
      error("lz4decompress: output limit exceeded (" .. tostring(limit) .. " bytes)", 0)
    end
    -- Byte-by-byte copy supports overlapping matches (offset < matchLen).
    for k = 1, matchLen do
      outLen = outLen + 1
      bytes[outLen] = bytes[outLen - offset]
    end
  end
  return table.concat(bytes)
end

----------------------------------------------------------------------
-- crypt.hash: fnv1a + djb2 ONLY (md5/sha are NOT faked)
----------------------------------------------------------------------

local HASH_HEX = "0123456789ABCDEF"

-- Exact (a * b) mod 2^32 for 32-bit a,b using 16-bit splits and plain
-- arithmetic so no product exceeds 2^33 (< 2^53, Luau numbers are doubles)
-- and bit32 only ever receives in-range unsigned values.
local function mul32(a, b)
  local aLo = a % 65536
  local aHi = math.floor(a / 65536)
  local bLo = b % 65536
  local bHi = math.floor(b / 65536)
  local low = aLo * bLo
  local cross = (aLo * bHi + aHi * bLo) % 65536
  return (low + cross * 65536) % 4294967296
end

local function hex32(n)
  local out = {}
  local cur = n % 4294967296
  for i = 8, 1, -1 do
    local nib = cur % 16
    out[i] = string.sub(HASH_HEX, nib + 1, nib + 1)
    cur = (cur - nib) / 16
  end
  return table.concat(out)
end

local function fnv1a32(data)
  local h = 2166136261 -- FNV offset basis
  for i = 1, #data do
    local byte = string.byte(data, i)
    h = bit32.bxor(h, byte)
    h = mul32(h, 16777619) -- FNV prime
  end
  return hex32(h)
end

local function djb2_32(data)
  local h = 5381 -- djb2 seed
  for i = 1, #data do
    local byte = string.byte(data, i)
    h = (h * 33 + byte) % 4294967296
  end
  return hex32(h)
end

local HASH_ALGOS = {
  fnv1a = fnv1a32,
  djb2 = djb2_32,
}

-- Accepts both hash(data, algo) (UNC order) and hash(algo, data).
local function cryptHashImpl(arg1, arg2)
  if bit32 == nil then error("crypt.hash unavailable: bit32 missing", 0) end
  local algo, data = nil, nil
  local second = nil
  if type(arg2) == "string" then second = string.lower(trimString(arg2)) end
  if second ~= nil and HASH_ALGOS[second] ~= nil then
    algo, data = second, arg1
  else
    local first = nil
    if type(arg1) == "string" then first = string.lower(trimString(arg1)) end
    if first ~= nil and HASH_ALGOS[first] ~= nil then
      algo, data = first, arg2
    end
  end
  if algo == nil then
    error(
      "crypt.hash: unsupported algorithm (pure-Luau polyfill supports only 'fnv1a' and 'djb2'; md5/sha are not faked)",
      0
    )
  end
  if type(data) ~= "string" then
    error("crypt.hash: data must be a string, got " .. type(data), 0)
  end
  return HASH_ALGOS[algo](data)
end

----------------------------------------------------------------------
-- crypt.generatebytes / crypt.generatekey (base64 random bytes; NOT CSPRNG)
----------------------------------------------------------------------

local RNG = nil
do
  local ok, r = pcall(function() return Random.new() end)
  if ok and r ~= nil then RNG = r end
end

local function randomByte()
  if RNG ~= nil then
    local ok, b = pcall(function() return RNG:NextInteger(0, 255) end)
    if ok and type(b) == "number" then return b end
  end
  return math.random(0, 255)
end

local CRYPT_MAX_RANDOM_BYTES = 1048576

local function cryptGenerateBytesImpl(size)
  if bit32 == nil then error("crypt.generatebytes unavailable: bit32 missing", 0) end
  local n = tonumber(size)
  if n == nil or n < 0 or math.floor(n) ~= n then
    error("crypt.generatebytes: size must be a non-negative integer", 0)
  end
  if n > CRYPT_MAX_RANDOM_BYTES then
    error("crypt.generatebytes: size exceeds cap " .. tostring(CRYPT_MAX_RANDOM_BYTES), 0)
  end
  local chars = {}
  for i = 1, n do
    chars[i] = string.char(randomByte())
  end
  return base64EncodeImpl(table.concat(chars))
end

local function cryptGenerateKeyImpl()
  return cryptGenerateBytesImpl(32)
end

----------------------------------------------------------------------
-- Virtual rconsole family (in-memory logical console; no OS window)
----------------------------------------------------------------------

local CONSOLE = {
  active = false,
  title = "",
  buffer = {},
  inputQueue = {},
  maxBuffer = 1000,
}

local function rconsoleClearImpl()
  CONSOLE.buffer = {}
  return nil
end

local function rconsoleCreateImpl()
  CONSOLE.active = true
  return nil
end

local function rconsoleDestroyImpl()
  CONSOLE.active = false
  CONSOLE.buffer = {}
  return nil
end

local function rconsoleInputImpl()
  local q = CONSOLE.inputQueue
  if #q > 0 then
    return table.remove(q, 1)
  end
  return "" -- pure Luau cannot block on host stdin
end

local function rconsolePrintImpl(text, _color)
  local s = tostringSafe(text)
  table.insert(CONSOLE.buffer, s)
  while #CONSOLE.buffer > CONSOLE.maxBuffer do
    table.remove(CONSOLE.buffer, 1)
  end
  return nil
end

local function rconsoleSetTitleImpl(title)
  CONSOLE.title = tostringSafe(title)
  return nil
end

----------------------------------------------------------------------
-- Closure kind via debug.info(f, "s") == "[C]" (Luau RFC)
----------------------------------------------------------------------

local function closureSource(f)
  if type(f) ~= "function" then return nil end
  if type(DEBUG_LIB) ~= "table" then return nil end
  local infoFn = safeIndex(DEBUG_LIB, "info")
  if type(infoFn) ~= "function" then return nil end
  local ok, s = pcall(infoFn, f, "s")
  if ok and type(s) == "string" then return s end
  return nil
end

local function iscclosureImpl(f)
  if type(f) ~= "function" then return false end
  return closureSource(f) == "[C]"
end

local function islclosureImpl(f)
  if type(f) ~= "function" then return false end
  local src = closureSource(f)
  if src == nil then return true end -- degraded: debug.info unavailable
  return src ~= "[C]"
end

----------------------------------------------------------------------
-- identifyexecutor stub (configurable via GENv.__ROBLOX_MCP_EXECUTOR_NAME__)
----------------------------------------------------------------------

local function identifyExecutorImpl()
  local name = safeIndex(GENv, "__ROBLOX_MCP_EXECUTOR_NAME__")
  if type(name) ~= "string" or name == "" then name = "unknown" end
  local version = safeIndex(GENv, "__ROBLOX_MCP_EXECUTOR_VERSION__")
  if type(version) ~= "string" or version == "" then version = "0.1.0" end
  return name, version
end

----------------------------------------------------------------------
-- getrenv capture (best-effort game env; requires env split for legacy check)
----------------------------------------------------------------------

local GAME_ENV = nil
if type(getfenv) == "function" then
  local ok, e = pcall(getfenv, 0)
  if ok and type(e) == "table" then GAME_ENV = e end
  if GAME_ENV == nil or GAME_ENV == GENv then
    local ok2, e2 = pcall(function() return getfenv(print) end)
    if ok2 and type(e2) == "table" and e2 ~= GENv then GAME_ENV = e2 end
  end
end

----------------------------------------------------------------------
-- DataModel enumeration approximations (tier C; pcall-wrapped, capped)
----------------------------------------------------------------------

local MAX_SCRIPT_RESULTS = 10000
local MAX_INSTANCE_RESULTS = 50000

local function isA(inst, className)
  if inst == nil then return false end
  local ok, res = pcall(function() return inst:IsA(className) end)
  return ok and res == true
end

local function isEnabledScript(inst)
  local ok, enabled = pcall(function() return inst.Enabled end)
  if ok and enabled == false then return false end
  return true
end

local function collectScriptsImpl(mode)
  local g = resolveGame()
  local out = {}
  if g == nil then return out end
  local ok, desc = pcall(function() return g:GetDescendants() end)
  if not ok or type(desc) ~= "table" then return out end
  for i = 1, #desc do
    if #out >= MAX_SCRIPT_RESULTS then break end
    local d = desc[i]
    if mode == "loadedmodules" then
      if isA(d, "ModuleScript") then
        table.insert(out, d)
      end
    elseif mode == "runnables" then
      if isA(d, "ModuleScript") then
        table.insert(out, d)
      elseif isA(d, "LocalScript") and isEnabledScript(d) then
        table.insert(out, d)
      end
    elseif mode == "running" then
      if (isA(d, "BaseScript") or isA(d, "ModuleScript")) and isEnabledScript(d) then
        table.insert(out, d)
      end
    else -- "all" scripts
      if isA(d, "BaseScript") or isA(d, "ModuleScript") then
        table.insert(out, d)
      end
    end
  end
  return out
end

local function getInstancesImpl()
  local g = resolveGame()
  local out = {}
  if g == nil then return out end
  table.insert(out, g)
  local ok, desc = pcall(function() return g:GetDescendants() end)
  if ok and type(desc) == "table" then
    for i = 1, #desc do
      if #out >= MAX_INSTANCE_RESULTS then break end
      table.insert(out, desc[i])
    end
  end
  return out
end

----------------------------------------------------------------------
-- isrbxactive approximation (UserInputService focus events)
----------------------------------------------------------------------

local RBX_ACTIVE = { focused = false, connected = false }
do
  local uis = getServiceSafe("UserInputService")
  if uis ~= nil then
    local ok1 = pcall(function()
      uis.WindowFocused:Connect(function()
        RBX_ACTIVE.focused = true
      end)
    end)
    local ok2 = pcall(function()
      uis.WindowFocusReleased:Connect(function()
        RBX_ACTIVE.focused = false
      end)
    end)
    RBX_ACTIVE.connected = ok1 and ok2
  end
end

local function isrbxactiveImpl()
  return RBX_ACTIVE.focused == true
end

----------------------------------------------------------------------
-- VirtualInputManager wrappers (tier C input; honest call-time pcall)
----------------------------------------------------------------------

local VIM_CACHE = nil

local function getVirtualInputManager()
  if VIM_CACHE ~= nil then return VIM_CACHE end
  local svc, err = getServiceSafe("VirtualInputManager")
  if svc ~= nil then
    VIM_CACHE = svc
    return svc
  end
  return nil, err
end

-- Returns true on success, or false, errString. Never throws.
local function callVirtualInput(method, ...)
  local vim, svcErr = getVirtualInputManager()
  if vim == nil then
    return false, "VirtualInputManager unavailable (RobloxScriptSecurity?): " .. tostringSafe(svcErr)
  end
  local fn = safeIndex(vim, method)
  if not isFunctionValue(fn) then
    return false, "VirtualInputManager." .. tostring(method) .. " is unavailable"
  end
  local ok, err = pcall(fn, vim, ...)
  if ok then return true end
  return false, "VirtualInputManager." .. tostring(method) .. " blocked/failed: " .. tostringSafe(err)
end

local function currentMousePosition()
  local uis = getServiceSafe("UserInputService")
  if uis ~= nil then
    local ok, loc = pcall(function() return uis:GetMouseLocation() end)
    if ok and loc ~= nil then
      local okX, x = pcall(function() return loc.X end)
      local okY, y = pcall(function() return loc.Y end)
      if okX and okY and type(x) == "number" and type(y) == "number" then
        return math.floor(x), math.floor(y)
      end
    end
  end
  return 0, 0
end

local function mouseButtonEvent(buttonNum, isDown)
  local x, y = currentMousePosition()
  -- Roblox VIM signature: SendMouseButtonEvent(x, y, mouseButton, isDown, layerCollector, repeatCount)
  return callVirtualInput("SendMouseButtonEvent", x, y, buttonNum, isDown, nil, 1)
end

local function mouse1ClickImpl()
  local ok, err = mouseButtonEvent(0, true)
  if not ok then return false, err end
  return mouseButtonEvent(0, false)
end

local function mouse1PressImpl()
  return mouseButtonEvent(0, true)
end

local function mouse1ReleaseImpl()
  return mouseButtonEvent(0, false)
end

local function mouse2ClickImpl()
  local ok, err = mouseButtonEvent(1, true)
  if not ok then return false, err end
  return mouseButtonEvent(1, false)
end

local function mouse2PressImpl()
  return mouseButtonEvent(1, true)
end

local function mouse2ReleaseImpl()
  return mouseButtonEvent(1, false)
end

local function mouseMoveAbsImpl(x, y)
  local nx, ny = tonumber(x), tonumber(y)
  if nx == nil or ny == nil then
    return false, "mousemoveabs expects numeric x, y"
  end
  -- VIM SendMouseMoveEvent(x, y, layerCollector) takes screen coordinates.
  return callVirtualInput("SendMouseMoveEvent", nx, ny, nil)
end

local function mouseMoveRelImpl(dx, dy)
  local nx, ny = tonumber(dx), tonumber(dy)
  if nx == nil or ny == nil then
    return false, "mousemoverel expects numeric dx, dy"
  end
  return callVirtualInput("SendMouseMoveDeltaEvent", nx, ny, nil)
end

local function mouseScrollImpl(delta)
  local d = tonumber(delta)
  if d == nil then
    return false, "mousescroll expects a numeric delta"
  end
  local x, y = currentMousePosition()
  -- Positive delta = scroll forward/up.
  return callVirtualInput("SendMouseWheelEvent", x, y, d > 0, nil)
end

-- Keyboard companions (catalog-only; same honest VIM wrapper approach).
local function resolveKeyInput(key)
  if key == nil then return nil, "key is nil" end
  local vt = typeofSafe(key)
  if vt == "EnumItem" or type(key) == "number" then return key, nil end
  if type(key) == "string" then
    local ok, enumKey = pcall(function() return Enum.KeyCode[key] end)
    if ok and enumKey ~= nil then return enumKey, nil end
  end
  return nil, "unable to resolve key: " .. tostringSafe(key)
end

local function keyEvent(isDown, key)
  local kc, kerr = resolveKeyInput(key)
  if kc == nil then
    return false, "key input: " .. tostringSafe(kerr)
  end
  -- Roblox VIM signature: SendKeyEvent(isPressed, keyCode, isRepeatedKey, layerCollector)
  return callVirtualInput("SendKeyEvent", isDown, kc, false, nil)
end

local function keyPressImpl(key)
  return keyEvent(true, key)
end

local function keyReleaseImpl(key)
  return keyEvent(false, key)
end

local function keyClickImpl(key)
  local ok, err = keyEvent(true, key)
  if not ok then return false, err end
  return keyEvent(false, key)
end

----------------------------------------------------------------------
-- Namespace shells: Drawing (A shell + Fonts), WebSocket (A shell only)
----------------------------------------------------------------------

local DRAWING_FONTS = { UI = 0, System = 1, Plex = 2, Monospace = 3 }

local function drawingNewUnavailable(...)
  error("Drawing.new: native Drawing renderer unavailable in pure-Luau polyfill (tier D; no fake renderer)", 0)
end

----------------------------------------------------------------------
-- Clipboard via host bridge (tier B): setclipboard/getclipboard + aliases.
-- Standalone polyfill pack has no loader http helper, so it resolves the
-- executor HTTP globals (request/http_request/syn.request/syn.http_request)
-- DIRECTLY at CALL time and POSTs/GETs <bridge>/clipboard. Bridge URL is
-- GENv.__ROBLOX_MCP_BRIDGE_URL__ when the loader sets it, else the default.
-- Headers is OMITTED entirely when empty (empty-table JSON bug guard).
----------------------------------------------------------------------

local function clipboardBridgeUrl()
  local url = safeIndex(GENv, "__ROBLOX_MCP_BRIDGE_URL__")
  if type(url) ~= "string" or url == "" then url = "http://127.0.0.1:8787" end
  url = string.gsub(url, "/+$", "")
  return url
end

local CLIPBOARD_HTTP_CANDIDATES = { "request", "http_request", "syn.request", "syn.http_request" }

-- Forward declaration: the bridge-backed `request` polyfill (bridge
-- fs/proxy section below). The clipboard resolver must skip it, or bridge
-- calls would recurse through /proxy/http back to a loopback URL.
local bridgeRequestImpl = nil

local function resolveClipboardHttpFn()
  for i = 1, #CLIPBOARD_HTTP_CANDIDATES do
    local fn = getValue(CLIPBOARD_HTTP_CANDIDATES[i])
    if isFunctionValue(fn) and fn ~= bridgeRequestImpl then return fn, CLIPBOARD_HTTP_CANDIDATES[i] end
  end
  return nil, nil
end

local function jsonEscapeString(s)
  s = string.gsub(s, "\\", "\\\\")
  s = string.gsub(s, '"', '\\"')
  s = string.gsub(s, "\n", "\\n")
  s = string.gsub(s, "\r", "\\r")
  s = string.gsub(s, "\t", "\\t")
  s = string.gsub(s, "\b", "\\b")
  s = string.gsub(s, "\f", "\\f")
  return s
end

local function utf8Encode(cp)
  if cp < 128 then return string.char(cp) end
  if cp < 2048 then
    return string.char(192 + math.floor(cp / 64), 128 + (cp % 64))
  end
  if cp < 65536 then
    return string.char(224 + math.floor(cp / 4096), 128 + (math.floor(cp / 64) % 64), 128 + (cp % 64))
  end
  return string.char(240 + math.floor(cp / 262144), 128 + (math.floor(cp / 4096) % 64), 128 + (math.floor(cp / 64) % 64), 128 + (cp % 64))
end

local function jsonExtractString(body, field)
  if type(body) ~= "string" then return nil end
  local pattern = '"' .. field .. '"%s*:%s*"'
  local _, strEnd = string.find(body, pattern)
  if strEnd == nil then return nil end
  local out = {}
  local i = strEnd + 1
  while i <= #body do
    local c = string.sub(body, i, i)
    if c == '"' then return table.concat(out) end
    if c == "\\" then
      local nxt = string.sub(body, i + 1, i + 1)
      if nxt == "n" then table.insert(out, "\n")
      elseif nxt == "r" then table.insert(out, "\r")
      elseif nxt == "t" then table.insert(out, "\t")
      elseif nxt == "b" then table.insert(out, "\b")
      elseif nxt == "f" then table.insert(out, "\f")
      elseif nxt == '"' then table.insert(out, '"')
      elseif nxt == "\\" then table.insert(out, "\\")
      elseif nxt == "/" then table.insert(out, "/")
      elseif nxt == "u" then
        local hex = string.sub(body, i + 2, i + 5)
        local cp = tonumber(hex, 16)
        if cp ~= nil then table.insert(out, utf8Encode(cp)) end
        i = i + 4
      else table.insert(out, nxt) end
      i = i + 2
    else
      table.insert(out, c)
      i = i + 1
    end
  end
  return nil
end

local function clipboardBridgeError(body, status)
  local msg = jsonExtractString(body, "message") or jsonExtractString(body, "error")
  local code = jsonExtractString(body, "code")
  if msg ~= nil and code ~= nil then return code .. ": " .. msg end
  if msg ~= nil then return msg end
  return "bridge clipboard request failed (status " .. tostringSafe(status) .. ")"
end

-- Returns status, bodyString OR nil, errorString. Never throws.
local function clipboardHttpRequest(method, path, reqBody)
  local fn, usedName = resolveClipboardHttpFn()
  if fn == nil then
    return nil, "no HTTP function available for clipboard bridge; tried: " .. table.concat(CLIPBOARD_HTTP_CANDIDATES, ", ")
  end
  local headers = {}
  if method == "POST" then headers["Content-Type"] = "application/json" end
  local token = safeIndex(GENv, "__ROBLOX_MCP_BRIDGE_TOKEN__")
  if type(token) == "string" and token ~= "" then headers["x-roblox-mcp-token"] = token end
  local opts = { Url = clipboardBridgeUrl() .. path, Method = method }
  if next(headers) ~= nil then opts.Headers = headers end
  if reqBody ~= nil then opts.Body = reqBody end
  local ok, resp = pcall(fn, opts)
  if not ok then
    return nil, "HTTP " .. tostringSafe(usedName) .. " failed for " .. tostring(method) .. " " .. path .. ": " .. tostringSafe(resp)
  end
  if type(resp) == "string" then return 200, resp end
  if type(resp) ~= "table" then return nil, "unexpected clipboard bridge response type: " .. type(resp) end
  local status = resp.Status or resp.StatusCode or resp.statusCode or resp.status or 0
  local respBody = resp.Body or resp.body or ""
  if type(respBody) ~= "string" then respBody = tostringSafe(respBody) end
  return status, respBody
end

local function setclipboardImpl(text)
  if type(text) ~= "string" then return false, "setclipboard expects a string, got " .. type(text) end
  if #text > 262144 then return false, "setclipboard text exceeds 256KB cap" end
  local body = '{"text":"' .. jsonEscapeString(text) .. '"}'
  local status, respBody = clipboardHttpRequest("POST", "/clipboard", body)
  if status == nil then return false, respBody end
  if status < 200 or status >= 300 then return false, clipboardBridgeError(respBody, status) end
  return true
end

local function getclipboardImpl()
  local status, respBody = clipboardHttpRequest("GET", "/clipboard", nil)
  if status == nil then return false, respBody end
  if status < 200 or status >= 300 then return false, clipboardBridgeError(respBody, status) end
  local text = jsonExtractString(respBody, "text")
  if text == nil then return false, "bridge clipboard response missing text field" end
  return text
end

----------------------------------------------------------------------
-- Bridge filesystem (tier B via /fs/*) + HTTP proxy (tier B via
-- /proxy/http). Same transport as clipboard above: executor HTTP globals
-- resolved at call time, bridge token header, empty-Headers omission, and
-- the bridge-backed `request` polyfill excluded from resolution so bridge
-- calls never recurse through the proxy to a loopback URL. Bridge shapes
-- (src/bridge.ts): POST /fs/read {path} -> {ok, content}; /fs/write and
-- /fs/append {path, content} -> {ok}; /fs/list {path} -> {ok, entries:
-- string[]}; /fs/stat {path} -> {ok, isfile, isfolder}; /fs/mkdir {path}
-- -> {ok}; /fs/remove {path, recursive?} -> {ok}; POST /proxy/http
-- {url, method, headers?, body?} -> {ok, StatusCode, Status, Body,
-- Headers, Success}. Failures throw like the native executor functions.
----------------------------------------------------------------------

-- Decode one JSON string starting at body[startPos] == '"'. Returns the
-- decoded string and the index just past the closing quote, or nil.
local function jsonReadStringAt(body, startPos)
  if type(body) ~= "string" or string.sub(body, startPos, startPos) ~= '"' then return nil end
  local parts = {}
  local j = startPos + 1
  while j <= #body do
    local c = string.sub(body, j, j)
    if c == '"' then return table.concat(parts), j + 1 end
    if c == "\\" then
      local nxt = string.sub(body, j + 1, j + 1)
      if nxt == "n" then table.insert(parts, "\n")
      elseif nxt == "r" then table.insert(parts, "\r")
      elseif nxt == "t" then table.insert(parts, "\t")
      elseif nxt == "b" then table.insert(parts, "\b")
      elseif nxt == "f" then table.insert(parts, "\f")
      elseif nxt == '"' then table.insert(parts, '"')
      elseif nxt == "\\" then table.insert(parts, "\\")
      elseif nxt == "/" then table.insert(parts, "/")
      elseif nxt == "u" then
        local hex = string.sub(body, j + 2, j + 5)
        local cp = tonumber(hex, 16)
        if cp ~= nil then table.insert(parts, utf8Encode(cp)) end
        j = j + 4
      else table.insert(parts, nxt) end
      j = j + 2
    else
      table.insert(parts, c)
      j = j + 1
    end
  end
  return nil
end

local function jsonBoolField(body, field)
  if type(body) ~= "string" then return nil end
  if string.find(body, '"' .. field .. '"%s*:%s*true') ~= nil then return true end
  if string.find(body, '"' .. field .. '"%s*:%s*false') ~= nil then return false end
  return nil
end

local function bridgeFsCall(route, reqBody)
  local status, respBody = clipboardHttpRequest("POST", route, reqBody)
  if status == nil then error("bridge fs " .. route .. " failed: " .. tostringSafe(respBody), 0) end
  if status < 200 or status >= 300 then error(clipboardBridgeError(respBody, status), 0) end
  return respBody
end

local function bridgeFsPathBody(path)
  return '{"path":"' .. jsonEscapeString(path) .. '"}'
end

local function bridgeFsStat(path)
  local body = bridgeFsCall("/fs/stat", bridgeFsPathBody(path))
  return jsonBoolField(body, "isfile") == true, jsonBoolField(body, "isfolder") == true
end

local function readfileImpl(path)
  if type(path) ~= "string" then error("readfile expects a string path, got " .. type(path), 0) end
  local body = bridgeFsCall("/fs/read", bridgeFsPathBody(path))
  local content = jsonExtractString(body, "content")
  if content == nil then error("bridge /fs/read response missing content field", 0) end
  return content
end

local function writefileImpl(path, content)
  if type(path) ~= "string" then error("writefile expects a string path, got " .. type(path), 0) end
  if type(content) ~= "string" then error("writefile expects string content, got " .. type(content), 0) end
  bridgeFsCall("/fs/write", '{"path":"' .. jsonEscapeString(path) .. '","content":"' .. jsonEscapeString(content) .. '"}')
  return true
end

local function appendfileImpl(path, content)
  if type(path) ~= "string" then error("appendfile expects a string path, got " .. type(path), 0) end
  if type(content) ~= "string" then error("appendfile expects string content, got " .. type(content), 0) end
  bridgeFsCall("/fs/append", '{"path":"' .. jsonEscapeString(path) .. '","content":"' .. jsonEscapeString(content) .. '"}')
  return true
end

local function listfilesImpl(path)
  if path == nil then path = "" end
  if type(path) ~= "string" then error("listfiles expects a string path, got " .. type(path), 0) end
  local body = bridgeFsCall("/fs/list", bridgeFsPathBody(path))
  local out = {}
  local entriesPos = string.find(body, '"entries"', 1, true)
  if entriesPos == nil then error("bridge /fs/list response missing entries field", 0) end
  local i = string.find(body, "[", entriesPos, true)
  if i == nil then return out end
  i = i + 1
  while i <= #body do
    local c = string.sub(body, i, i)
    if c == "]" then break end
    if c == '"' then
      local value, nextPos = jsonReadStringAt(body, i)
      if value == nil then break end
      table.insert(out, value)
      i = nextPos
    else
      i = i + 1
    end
  end
  return out
end

local function isfileImpl(path)
  if type(path) ~= "string" then error("isfile expects a string path, got " .. type(path), 0) end
  local isFile = bridgeFsStat(path)
  return isFile
end

local function isfolderImpl(path)
  if type(path) ~= "string" then error("isfolder expects a string path, got " .. type(path), 0) end
  local _, isFolder = bridgeFsStat(path)
  return isFolder
end

local function makefolderImpl(path)
  if type(path) ~= "string" then error("makefolder expects a string path, got " .. type(path), 0) end
  bridgeFsCall("/fs/mkdir", bridgeFsPathBody(path))
  return true
end

-- The host /fs/remove deletes a folder when the path is one, so delfile /
-- delfolder stat-guard first to keep the native file-vs-folder contract.
local function delfileImpl(path)
  if type(path) ~= "string" then error("delfile expects a string path, got " .. type(path), 0) end
  local _, isFolder = bridgeFsStat(path)
  if isFolder then error("delfile: '" .. path .. "' is a folder", 0) end
  bridgeFsCall("/fs/remove", bridgeFsPathBody(path))
  return true
end

local function delfolderImpl(path, opts)
  if type(path) ~= "string" then error("delfolder expects a string path, got " .. type(path), 0) end
  local isFile = bridgeFsStat(path)
  if isFile then error("delfolder: '" .. path .. "' is a file", 0) end
  local body = bridgeFsPathBody(path)
  if type(opts) == "table" and opts.recursive == false then
    body = '{"path":"' .. jsonEscapeString(path) .. '","recursive":false}'
  end
  bridgeFsCall("/fs/remove", body)
  return true
end

-- Flat JSON object of strings (the proxy Headers shape) starting at the
-- first '{' at or after fromPos. Returns a Lua table (possibly empty).
local function jsonReadFlatStringObject(body, fromPos)
  local out = {}
  if type(body) ~= "string" then return out end
  local openPos = string.find(body, "{", fromPos or 1, true)
  if openPos == nil then return out end
  local i = openPos + 1
  while i <= #body do
    local c = string.sub(body, i, i)
    if c == "}" then break end
    if c == '"' then
      local keyStr, afterKey = jsonReadStringAt(body, i)
      if keyStr == nil then break end
      local colonPos = string.find(body, ":", afterKey, true)
      if colonPos == nil then break end
      local v = colonPos + 1
      while v <= #body and string.match(string.sub(body, v, v), "%s") ~= nil do v = v + 1 end
      if string.sub(body, v, v) == '"' then
        local valueStr, afterValue = jsonReadStringAt(body, v)
        if valueStr == nil then break end
        out[keyStr] = valueStr
        i = afterValue
      else
        break
      end
    else
      i = i + 1
    end
  end
  return out
end

-- Executor request(opts) shape: {Url, Method, Headers, Body} in, response
-- table {StatusCode, Status, Body, Headers, Success} out (the documented
-- request signature). Lowercase url/method fields are also read.
bridgeRequestImpl = function(opts)
  if type(opts) ~= "table" then error("request expects an options table {Url, Method, Headers, Body}", 0) end
  local url = opts.Url or opts.url
  if type(url) ~= "string" or url == "" then error("request requires opts.Url (non-empty string)", 0) end
  local method = opts.Method or opts.method or "GET"
  if type(method) ~= "string" then method = tostringSafe(method) end
  local parts = { '{"url":"' .. jsonEscapeString(url) .. '","method":"' .. jsonEscapeString(string.upper(method)) .. '"' }
  if type(opts.Headers) == "table" and next(opts.Headers) ~= nil then
    local headerParts = {}
    for hk, hv in pairs(opts.Headers) do
      table.insert(headerParts, '"' .. jsonEscapeString(tostringSafe(hk)) .. '":"' .. jsonEscapeString(tostringSafe(hv)) .. '"')
    end
    table.insert(parts, ',"headers":{' .. table.concat(headerParts, ",") .. '}')
  end
  if opts.Body ~= nil then
    table.insert(parts, ',"body":"' .. jsonEscapeString(tostringSafe(opts.Body)) .. '"')
  end
  table.insert(parts, "}")
  local status, respBody = clipboardHttpRequest("POST", "/proxy/http", table.concat(parts))
  if status == nil then error("bridge proxy request failed: " .. tostringSafe(respBody), 0) end
  if status < 200 or status >= 300 then error(clipboardBridgeError(respBody, status), 0) end
  local code = tonumber(string.match(respBody, '"StatusCode"%s*:%s*(%d+)'))
  if code == nil then code = tonumber(string.match(respBody, '"Status"%s*:%s*(%d+)')) end
  if code == nil then code = 0 end
  local headersOut = {}
  local headersPos = string.find(respBody, '"Headers"', 1, true)
  if headersPos ~= nil then headersOut = jsonReadFlatStringObject(respBody, headersPos) end
  local respText = jsonExtractString(respBody, "Body")
  return {
    StatusCode = code, Status = code,
    Body = respText or "", Headers = headersOut,
    Success = jsonBoolField(respBody, "Success") == true,
  }
end

-- Identity marker so the loader transport can tell this bridge-backed impl
-- apart from a native executor request (see resolveHttpFn in loader.lua):
-- transport traffic must never route through /proxy/http to loopback.
pcall(function() GENv.__ROBLOX_MCP_BRIDGE_REQUEST__ = bridgeRequestImpl end)

----------------------------------------------------------------------
-- Install: tier A (pure Luau) -- each guard explicit, each body pcall-isolated
----------------------------------------------------------------------

tryInstall("getgenv", function()
  if type(getValue("getgenv")) == "nil" then
    local function getgenvImpl()
      return GENv
    end
    assignGlobal("getgenv", getgenvImpl)
  end
end)

tryInstall("getrenv", function()
  if type(getValue("getrenv")) == "nil" then
    if type(GAME_ENV) ~= "table" then
      recordSkip("getrenv", "getfenv unavailable; cannot capture game environment")
      return
    end
    local captured = GAME_ENV
    local function getrenvImpl()
      return captured
    end
    assignGlobal("getrenv", getrenvImpl)
  end
end)

tryInstall("isreadonly", function()
  if type(getValue("isreadonly")) == "nil" then
    local isfrozen = nil
    if type(TABLE_LIB) == "table" then isfrozen = safeIndex(TABLE_LIB, "isfrozen") end
    if not isFunctionValue(isfrozen) then
      recordSkip("isreadonly", "table.isfrozen unavailable; cannot detect frozen tables")
      return
    end
    local function isreadonlyImpl(t)
      if type(t) ~= "table" then return false end
      local ok, frozen = pcall(isfrozen, t)
      if ok then return frozen == true end
      return false
    end
    assignGlobal("isreadonly", isreadonlyImpl)
  end
end)

tryInstall("identifyexecutor", function()
  if type(getValue("identifyexecutor")) == "nil" then
    assignGlobal("identifyexecutor", identifyExecutorImpl)
  end
end)

tryInstall("getexecutorname", function()
  if type(getValue("getexecutorname")) == "nil" then
    assignGlobal("getexecutorname", resolveOr("identifyexecutor", identifyExecutorImpl))
  end
end)

tryInstall("base64encode", function()
  if type(getValue("base64encode")) == "nil" then
    if bit32 == nil then
      recordSkip("base64encode", BIT32_MISSING_REASON)
      return
    end
    assignGlobal("base64encode", base64EncodeImpl)
  end
end)

tryInstall("base64decode", function()
  if type(getValue("base64decode")) == "nil" then
    if bit32 == nil then
      recordSkip("base64decode", BIT32_MISSING_REASON)
      return
    end
    assignGlobal("base64decode", base64DecodeImpl)
  end
end)

tryInstall("lz4compress", function()
  if type(getValue("lz4compress")) == "nil" then
    assignGlobal("lz4compress", lz4CompressImpl)
  end
end)

tryInstall("lz4decompress", function()
  if type(getValue("lz4decompress")) == "nil" then
    assignGlobal("lz4decompress", lz4DecompressImpl)
  end
end)

tryInstall("islclosure", function()
  if type(getValue("islclosure")) == "nil" then
    local infoFn = nil
    if type(DEBUG_LIB) == "table" then infoFn = safeIndex(DEBUG_LIB, "info") end
    if not isFunctionValue(infoFn) then
      recordSkip("islclosure", "debug.info unavailable; cannot distinguish Lua/C closures")
      return
    end
    assignGlobal("islclosure", islclosureImpl)
  end
end)

tryInstall("iscclosure", function()
  if type(getValue("iscclosure")) == "nil" then
    local infoFn = nil
    if type(DEBUG_LIB) == "table" then infoFn = safeIndex(DEBUG_LIB, "info") end
    if not isFunctionValue(infoFn) then
      recordSkip("iscclosure", "debug.info unavailable; cannot distinguish Lua/C closures")
      return
    end
    assignGlobal("iscclosure", iscclosureImpl)
  end
end)

tryInstall("rconsoleclear", function()
  if type(getValue("rconsoleclear")) == "nil" then
    assignGlobal("rconsoleclear", rconsoleClearImpl)
  end
end)

tryInstall("consoleclear", function()
  if type(getValue("consoleclear")) == "nil" then
    assignGlobal("consoleclear", resolveOr("rconsoleclear", rconsoleClearImpl))
  end
end)

tryInstall("rconsolecreate", function()
  if type(getValue("rconsolecreate")) == "nil" then
    assignGlobal("rconsolecreate", rconsoleCreateImpl)
  end
end)

tryInstall("consolecreate", function()
  if type(getValue("consolecreate")) == "nil" then
    assignGlobal("consolecreate", resolveOr("rconsolecreate", rconsoleCreateImpl))
  end
end)

tryInstall("rconsoledestroy", function()
  if type(getValue("rconsoledestroy")) == "nil" then
    assignGlobal("rconsoledestroy", rconsoleDestroyImpl)
  end
end)

tryInstall("consoledestroy", function()
  if type(getValue("consoledestroy")) == "nil" then
    assignGlobal("consoledestroy", resolveOr("rconsoledestroy", rconsoleDestroyImpl))
  end
end)

tryInstall("rconsoleinput", function()
  if type(getValue("rconsoleinput")) == "nil" then
    assignGlobal("rconsoleinput", rconsoleInputImpl)
  end
end)

tryInstall("consoleinput", function()
  if type(getValue("consoleinput")) == "nil" then
    assignGlobal("consoleinput", resolveOr("rconsoleinput", rconsoleInputImpl))
  end
end)

tryInstall("rconsoleprint", function()
  if type(getValue("rconsoleprint")) == "nil" then
    assignGlobal("rconsoleprint", rconsolePrintImpl)
  end
end)

tryInstall("consoleprint", function()
  if type(getValue("consoleprint")) == "nil" then
    assignGlobal("consoleprint", resolveOr("rconsoleprint", rconsolePrintImpl))
  end
end)

tryInstall("rconsolesettitle", function()
  if type(getValue("rconsolesettitle")) == "nil" then
    assignGlobal("rconsolesettitle", rconsoleSetTitleImpl)
  end
end)

tryInstall("rconsolename", function()
  if type(getValue("rconsolename")) == "nil" then
    assignGlobal("rconsolename", resolveOr("rconsolesettitle", rconsoleSetTitleImpl))
  end
end)

tryInstall("consolesettitle", function()
  if type(getValue("consolesettitle")) == "nil" then
    assignGlobal("consolesettitle", resolveOr("rconsolesettitle", rconsoleSetTitleImpl))
  end
end)

tryInstall("crypt.base64encode", function()
  if type(getValue("crypt.base64encode")) == "nil" then
    if bit32 == nil then
      recordSkip("crypt.base64encode", BIT32_MISSING_REASON)
      return
    end
    assignPath("crypt.base64encode", base64EncodeImpl)
  end
end)

tryInstall("crypt.base64decode", function()
  if type(getValue("crypt.base64decode")) == "nil" then
    if bit32 == nil then
      recordSkip("crypt.base64decode", BIT32_MISSING_REASON)
      return
    end
    assignPath("crypt.base64decode", base64DecodeImpl)
  end
end)

tryInstall("crypt.hash", function()
  if type(getValue("crypt.hash")) == "nil" then
    if bit32 == nil then
      recordSkip("crypt.hash", BIT32_MISSING_REASON)
      return
    end
    assignPath("crypt.hash", cryptHashImpl)
  end
end)

tryInstall("crypt.generatebytes", function()
  if type(getValue("crypt.generatebytes")) == "nil" then
    if bit32 == nil then
      recordSkip("crypt.generatebytes", BIT32_MISSING_REASON)
      return
    end
    assignPath("crypt.generatebytes", cryptGenerateBytesImpl)
  end
end)

tryInstall("crypt.generatekey", function()
  if type(getValue("crypt.generatekey")) == "nil" then
    if bit32 == nil then
      recordSkip("crypt.generatekey", BIT32_MISSING_REASON)
      return
    end
    assignPath("crypt.generatekey", cryptGenerateKeyImpl)
  end
end)

tryInstall("crypt.encrypt", function()
  if type(getValue("crypt.encrypt")) == "nil" then
    recordSkip(
      "crypt.encrypt",
      "tier A but not implemented: AES-256 + mode driver is heavy and unverified without a Luau runtime; use host bridge crypto endpoint (research-recommended)"
    )
  end
end)

tryInstall("crypt.decrypt", function()
  if type(getValue("crypt.decrypt")) == "nil" then
    recordSkip(
      "crypt.decrypt",
      "tier A but not implemented: AES-256 + mode driver is heavy and unverified without a Luau runtime; use host bridge crypto endpoint (research-recommended)"
    )
  end
end)

tryInstall("Drawing", function()
  if type(getValue("Drawing")) == "nil" then
    assignGlobal("Drawing", {})
  end
end)

tryInstall("Drawing.Fonts", function()
  if type(getValue("Drawing.Fonts")) == "nil" then
    assignPath("Drawing.Fonts", DRAWING_FONTS)
  end
end)

tryInstall("Drawing.new", function()
  if type(getValue("Drawing.new")) == "nil" then
    local installedStub = false
    local stub = drawingNewUnavailable
    -- attach only via the same path helper; not tracked as installed (honest
    -- erroring stub, never presented as a functional Drawing renderer)
    if setPathValue("Drawing.new", stub) and getValue("Drawing.new") ~= nil then
      installedStub = true
    end
    if installedStub then
      recordSkip("Drawing.new", "tier D native renderer unavailable; installed erroring stub only (not functional Drawing)")
    else
      recordSkip("Drawing.new", "tier D native renderer unavailable; erroring stub could not be attached")
    end
  end
end)

tryInstall("WebSocket", function()
  if type(getValue("WebSocket")) == "nil" then
    assignGlobal("WebSocket", {})
  end
end)

----------------------------------------------------------------------
-- Install: tier C (standard Roblox API approximations)
----------------------------------------------------------------------

tryInstall("getscripts", function()
  if type(getValue("getscripts")) == "nil" then
    local function getscriptsImpl()
      return collectScriptsImpl("all")
    end
    assignGlobal("getscripts", getscriptsImpl)
  end
end)

tryInstall("getrunningscripts", function()
  if type(getValue("getrunningscripts")) == "nil" then
    local function getrunningscriptsImpl()
      return collectScriptsImpl("running")
    end
    assignGlobal("getrunningscripts", getrunningscriptsImpl)
  end
end)

tryInstall("getloadedmodules", function()
  if type(getValue("getloadedmodules")) == "nil" then
    local function getloadedmodulesImpl()
      return collectScriptsImpl("loadedmodules")
    end
    assignGlobal("getloadedmodules", getloadedmodulesImpl)
  end
end)

tryInstall("getrunnablescripts", function()
  if type(getValue("getrunnablescripts")) == "nil" then
    local function getrunnablescriptsImpl()
      return collectScriptsImpl("runnables")
    end
    assignGlobal("getrunnablescripts", getrunnablescriptsImpl)
  end
end)

tryInstall("getinstances", function()
  if type(getValue("getinstances")) == "nil" then
    assignGlobal("getinstances", getInstancesImpl)
  end
end)

tryInstall("isrbxactive", function()
  if type(getValue("isrbxactive")) == "nil" then
    assignGlobal("isrbxactive", isrbxactiveImpl)
  end
end)

tryInstall("isgameactive", function()
  if type(getValue("isgameactive")) == "nil" then
    assignGlobal("isgameactive", resolveOr("isrbxactive", isrbxactiveImpl))
  end
end)

tryInstall("mouse1click", function()
  if type(getValue("mouse1click")) == "nil" then
    assignGlobal("mouse1click", mouse1ClickImpl)
  end
end)

tryInstall("mouse1press", function()
  if type(getValue("mouse1press")) == "nil" then
    assignGlobal("mouse1press", mouse1PressImpl)
  end
end)

tryInstall("mouse1release", function()
  if type(getValue("mouse1release")) == "nil" then
    assignGlobal("mouse1release", mouse1ReleaseImpl)
  end
end)

tryInstall("mouse2click", function()
  if type(getValue("mouse2click")) == "nil" then
    assignGlobal("mouse2click", mouse2ClickImpl)
  end
end)

tryInstall("mouse2press", function()
  if type(getValue("mouse2press")) == "nil" then
    assignGlobal("mouse2press", mouse2PressImpl)
  end
end)

tryInstall("mouse2release", function()
  if type(getValue("mouse2release")) == "nil" then
    assignGlobal("mouse2release", mouse2ReleaseImpl)
  end
end)

tryInstall("mousemoveabs", function()
  if type(getValue("mousemoveabs")) == "nil" then
    assignGlobal("mousemoveabs", mouseMoveAbsImpl)
  end
end)

tryInstall("mousemoverel", function()
  if type(getValue("mousemoverel")) == "nil" then
    assignGlobal("mousemoverel", mouseMoveRelImpl)
  end
end)

tryInstall("mousescroll", function()
  if type(getValue("mousescroll")) == "nil" then
    assignGlobal("mousescroll", mouseScrollImpl)
  end
end)

-- Keyboard companions (catalog-only input names; same VIM wrapper contract).
tryInstall("keypress", function()
  if type(getValue("keypress")) == "nil" then
    assignGlobal("keypress", keyPressImpl)
  end
end)

tryInstall("keyrelease", function()
  if type(getValue("keyrelease")) == "nil" then
    assignGlobal("keyrelease", keyReleaseImpl)
  end
end)

tryInstall("keyclick", function()
  if type(getValue("keyclick")) == "nil" then
    assignGlobal("keyclick", keyClickImpl)
  end
end)

-- syn.request is a catalog-only alias of `request`; install ONLY if the
-- global request function exists (never fabricate an HTTP client here).
tryInstall("syn.request", function()
  if type(getValue("syn.request")) == "nil" then
    local requestFn = getValue("request")
    if type(requestFn) ~= "function" then
      recordSkip("syn.request", "global request function missing; syn.request alias not installed")
      return
    end
    assignPath("syn.request", requestFn)
  end
end)

-- Clipboard bridge polyfills (tier B via /clipboard): only if native missing.
tryInstall("setclipboard", function()
  if type(getValue("setclipboard")) == "nil" then
    assignGlobal("setclipboard", setclipboardImpl)
  end
end)

tryInstall("getclipboard", function()
  if type(getValue("getclipboard")) == "nil" then
    assignGlobal("getclipboard", getclipboardImpl)
  end
end)

tryInstall("setrbxclipboard", function()
  if type(getValue("setrbxclipboard")) == "nil" then
    assignGlobal("setrbxclipboard", setclipboardImpl)
  end
end)

tryInstall("toclipboard", function()
  if type(getValue("toclipboard")) == "nil" then
    assignGlobal("toclipboard", setclipboardImpl)
  end
end)

tryInstall("syn.write_clipboard", function()
  if type(getValue("syn.write_clipboard")) == "nil" then
    assignPath("syn.write_clipboard", setclipboardImpl)
  end
end)

-- Bridge filesystem + proxy polyfills (tier B via /fs/* and /proxy/http):
-- only if native missing. At call time the impls resolve a raw executor
-- HTTP global; with none present they fail honestly instead of faking.
tryInstall("readfile", function()
  if type(getValue("readfile")) == "nil" then
    assignGlobal("readfile", readfileImpl)
  end
end)

tryInstall("writefile", function()
  if type(getValue("writefile")) == "nil" then
    assignGlobal("writefile", writefileImpl)
  end
end)

tryInstall("appendfile", function()
  if type(getValue("appendfile")) == "nil" then
    assignGlobal("appendfile", appendfileImpl)
  end
end)

tryInstall("listfiles", function()
  if type(getValue("listfiles")) == "nil" then
    assignGlobal("listfiles", listfilesImpl)
  end
end)

tryInstall("isfile", function()
  if type(getValue("isfile")) == "nil" then
    assignGlobal("isfile", isfileImpl)
  end
end)

tryInstall("isfolder", function()
  if type(getValue("isfolder")) == "nil" then
    assignGlobal("isfolder", isfolderImpl)
  end
end)

tryInstall("makefolder", function()
  if type(getValue("makefolder")) == "nil" then
    assignGlobal("makefolder", makefolderImpl)
  end
end)

tryInstall("delfile", function()
  if type(getValue("delfile")) == "nil" then
    assignGlobal("delfile", delfileImpl)
  end
end)

tryInstall("delfolder", function()
  if type(getValue("delfolder")) == "nil" then
    assignGlobal("delfolder", delfolderImpl)
  end
end)

tryInstall("request", function()
  if type(getValue("request")) == "nil" then
    assignGlobal("request", bridgeRequestImpl)
  end
end)

-- syn.request alias (existing pattern): only once a global request exists.
-- The earlier syn.request installer runs before the bridge-backed request
-- above, so this second pass aliases it when only the polyfill exists.
tryInstall("syn.request", function()
  if type(getValue("syn.request")) == "nil" then
    local requestFn = getValue("request")
    if type(requestFn) == "function" then
      SKIPPED["syn.request"] = nil
      assignPath("syn.request", requestFn)
    end
  end
end)

----------------------------------------------------------------------
-- Record skipped bridge-tier (B) and impossible (D) items with reasons
-- when they are not natively present. Nothing here is stubbed/faked.
----------------------------------------------------------------------

-- Filesystem (readfile/writefile/appendfile/listfiles/isfile/isfolder/
-- makefolder/delfile/delfolder) and request are bridge-backed via /fs/*
-- and /proxy/http above, so they are no longer recorded here.
local BRIDGE_TIER_SKIPPED = {
  { "getcustomasset", "tier B: needs host content-provider asset endpoint" },
  { "loadfile", "tier B: needs bridge file read + native chunk compilation (D)" },
  { "WebSocket.connect", "tier B: needs host WebSocket relay endpoint" },
  { "dofile", "tier B: needs bridge file read + native chunk compilation (D)" },
  { "messagebox", "tier B: needs host OS dialog endpoint" },
  { "queue_on_teleport", "tier B: needs host/loader reattach queue endpoint" },
}

for i = 1, #BRIDGE_TIER_SKIPPED do
  local entry = BRIDGE_TIER_SKIPPED[i]
  local name = entry[1]
  local reason = entry[2]
  if type(getValue(name)) == "nil" then
    recordSkip(name, reason)
  end
end

local TIER_D_SKIPPED = {
  "getgc", "getreg", "filtergc", "getscripthash", "getsenv",
  "getscriptbytecode", "getscriptfromthread", "getcallingscript", "getscriptclosure",
  "getnamecallmethod", "getrawmetatable", "setrawmetatable", "setreadonly",
  "debug.getproto", "debug.getconstants", "debug.getprotos", "debug.setstack",
  "debug.getconstant", "debug.getupvalue", "debug.getupvalues", "debug.setupvalue",
  "debug.setconstant", "debug.getstack", "gethiddenproperty", "sethiddenproperty",
  "setthreadidentity", "getthreadidentity", "isscriptable", "setscriptable",
  "replicatesignal", "getconnections", "firesignal", "cleardrawcache",
  "isrenderobj", "getrenderproperty", "setrenderproperty", "cloneref",
  "fireclickdetector", "fireproximityprompt", "gethui", "compareinstances",
  "getcallbackvalue", "getnilinstances", "firetouchinterest", "clonefunction",
  "restorefunction", "isexecutorclosure", "newcclosure", "getfunctionhash",
  "checkcaller", "cache.invalidate", "cache.iscached", "cache.replace",
  "debug.getinfo", "setfpscap", "decompile", "fireresource",
}

for i = 1, #TIER_D_SKIPPED do
  local name = TIER_D_SKIPPED[i]
  if type(getValue(name)) == "nil" then
    recordSkip(name, "tier D: requires native VM/engine internals; not stubbed in pure-Luau pack")
  end
end

----------------------------------------------------------------------
-- Finalize: expose tracking tables on GENv and return installed table.
----------------------------------------------------------------------

pcall(function() GENv.__ROBLOX_MCP_POLYFILLS__ = INSTALLED end)
pcall(function() GENv.__ROBLOX_MCP_POLYFILLS_SKIPPED__ = SKIPPED end)

return INSTALLED
