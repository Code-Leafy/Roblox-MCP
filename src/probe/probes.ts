// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Capability probe suite (research/auto-tools.json probes[], 20 original
 * probes + 7 fix18-scan probes + probe.decompile_quality = 28: 14
 * presence-tier, 14 behavioral).
 * Every snippet is a self-contained Luau
 * chunk for the loader "execute" job: the runner prepends PRELUDE below and
 * each body returns one serializable table { ok = boolean, detail = ... }
 * (detail kept to strings/numbers/booleans so it survives the loader's JSON
 * encoding). Presence-tier probes only typeof/call read-only identity APIs;
 * behavioral probes do pure computation on fixed literals, loopback HTTP, or
 * (deepOnly, medium-risk) a temporary Drawing / first-script decompile.
 * Snippets never inject input, fire events, install hooks, write getgenv keys,
 * call setclipboard, or cleardrawcache.
 */

export interface ProbeDef {
  /** Research probe id, e.g. "probe.getgenv" (matches src/probe/requirements.ts). */
  name: string;
  tier: "presence" | "behavioral";
  /** Luau execute-job snippet returning { ok = ..., detail = ... }. */
  code: string;
  /** Capability names this probe validates. */
  gates: string[];
  timeoutMs: number;
  /** Medium-risk probes (decompile, Drawing): only ever run with deep:true. */
  deepOnly?: boolean;
  cleanupNote?: string;
}

/**
 * Self-contained helpers prepended by the runner (loader locals such as
 * resolveName are not visible inside a loadstring'd execute chunk).
 * `%BRIDGE_URL%` in the http probe is replaced by the runner with the
 * JSON-escaped bridge base URL.
 */
export const PRELUDE = `local function __isFn(v)
  if type(v) == "function" then return true end
  local ok, t = pcall(function() return typeof(v) end)
  return ok and t == "function"
end
local function __str(v)
  local ok, s = pcall(function() return tostring(v) end)
  if ok and type(s) == "string" then return s end
  return "<unprintable>"
end
local function __envs()
  local out = {}
  local ok, e = pcall(function() return getgenv() end)
  if ok and type(e) == "table" then out[#out + 1] = e end
  if type(_G) == "table" then out[#out + 1] = _G end
  local ok2, sh = pcall(function() return shared end)
  if ok2 and type(sh) == "table" then out[#out + 1] = sh end
  return out
end
local function __resolve(name)
  if type(name) ~= "string" or name == "" then return nil end
  local parts = {}
  for p in string.gmatch(name, "[^%.]+") do parts[#parts + 1] = p end
  for _, env in ipairs(__envs()) do
    local cur = env
    local good = true
    for i = 1, #parts do
      if type(cur) ~= "table" then good = false break end
      cur = cur[parts[i]]
      if cur == nil then good = false break end
    end
    if good and cur ~= nil then return cur end
  end
  return nil
end
`;

export type DecompileQualityChecks = Record<string, boolean>;
export interface DecompileQualityScore {
  score: number;
  checks: DecompileQualityChecks;
}

/**
 * Pure-TS mirror of the in-client `probe.decompile_quality` scoring.
 * Markers cover the task's pinned set (function, loop, if/then, table
 * constructor, string literal, vararg `...`, setmetatable) plus the
 * research/decompile-logic.json probeFixtureConstructs families the
 * fixture exercises (tail call, multret, upvalue capture, environment,
 * imports, special numbers, string escapes). The Luau snippet duplicates
 * these checks approximately (plain finds / Lua patterns); keep the two
 * lists in sync. Score = fraction of markers present. Non-string or
 * empty input scores 0 with every check false (never throws).
 */
const DECOMPILE_QUALITY_MARKERS: ReadonlyArray<readonly [string, RegExp]> = [
  ["function", /\bfunction\b/],
  ["loop", /\b(while|for|repeat)\b/],
  ["conditional", /\bif\b[\s\S]{0,80}?\bthen\b/],
  ["table", /\{[^}]*\}/],
  ["stringLiteral", /"[^"\n]*"|'[^'\n]*'/],
  ["vararg", /\.\.\./],
  ["upvalueCapture", /\bfor\b[\s\S]{0,160}?\bfunction\s*\([^)]*\)[\s\S]{0,80}?\breturn\s+[A-Za-z_]/],
  ["metatable", /\bsetmetatable\s*\(/],
  ["tailCall", /\breturn\s+[A-Za-z_][\w.]*\s*\(/],
  ["multret", /\breturn\s+[A-Za-z_][\w.]*\s*\(\s*\)|\blocal\s+[A-Za-z_][\w]*\s*,\s*[A-Za-z_][\w]*\s*=/],
  ["environment", /\b(getfenv|setfenv|_ENV)\b/],
  ["imports", /\b(game\.|math\.|string\.)[A-Za-z_]/],
  ["numbers", /0\s*\/\s*0|1\s*\/\s*0|-0\b|2\s*\^\s*53|0x[0-9a-fA-F]+/],
  ["stringEscape", /\\[0-9]{3}|\bstring\.char\s*\(/],
];

export function scoreDecompiledSource(src: unknown): DecompileQualityScore {
  const text = typeof src === "string" ? src : "";
  const checks: DecompileQualityChecks = {};
  let passed = 0;
  for (const [name, re] of DECOMPILE_QUALITY_MARKERS) {
    const hit = text.length > 0 && re.test(text);
    checks[name] = hit;
    if (hit) passed += 1;
  }
  return { score: DECOMPILE_QUALITY_MARKERS.length ? passed / DECOMPILE_QUALITY_MARKERS.length : 0, checks };
}

function def(
  name: string,
  tier: "presence" | "behavioral",
  gates: string[],
  timeoutMs: number,
  body: string,
  extra?: { deepOnly?: boolean; cleanupNote?: string },
): ProbeDef {
  return {
    name,
    tier,
    gates,
    timeoutMs,
    code: `-- probe:${name}\n${body}`,
    ...(extra?.deepOnly ? { deepOnly: true } : {}),
    ...(extra?.cleanupNote ? { cleanupNote: extra.cleanupNote } : {}),
  };
}

/** Fixed execution order (research probeRunnerDesign): presence first, cheap
 *  behavioral next, medium-risk deepOnly probes (decompile, Drawing) last. */
export const PROBES: ProbeDef[] = [
  // ---------------------------------------------------------- presence tier
  def("probe.getgenv", "presence", ["getgenv"], 500, `
local ok, env = pcall(function()
  if not __isFn(getgenv) then return nil end
  local e = getgenv()
  if type(e) ~= "table" then return nil end
  if getgenv() ~= e then return nil end -- identity only, no key writes
  return e
end)
return { ok = ok and type(env) == "table", detail = ok and "table" or "getgenv_failed" }
`, { cleanupNote: "none (no mutation, nothing to undo)" }),

  def("probe.getrenv", "presence", ["getrenv"], 500, `
local ok, r = pcall(function()
  if not __isFn(getrenv) then return nil end
  local e = getrenv()
  if type(e) ~= "table" then return nil end
  if e.game == nil then return nil end
  return e
end)
return { ok = ok and r ~= nil, detail = ok and r ~= nil and "table_with_game" or "getrenv_failed" }
`, { cleanupNote: "none" }),

  def("probe.executor_identity", "presence", ["identifyexecutor", "getexecutorname"], 250, `
local idFn = __resolve("identifyexecutor") or __resolve("getexecutorname")
if not __isFn(idFn) then return { ok = false, detail = "no_identifyexecutor" } end
local ok, name, ver = pcall(idFn)
local pass = ok and type(name) == "string" and name ~= ""
return { ok = pass, detail = pass and (__str(name) .. "@" .. __str(ver or "")) or "identity_failed" }
`, { cleanupNote: "none" }),

  def("probe.virtualinputmanager_service", "presence", ["VirtualInputManager"], 500, `
local ok, svc = pcall(function() return game:GetService("VirtualInputManager") end)
if not ok or svc == nil then return { ok = false, detail = "service_unavailable" } end
local okc, cn = pcall(function() return svc.ClassName end)
return { ok = okc and cn == "VirtualInputManager", detail = okc and __str(cn) or "classname_failed" }
`, { cleanupNote: "none (service lookup only; no input ever sent)" }),

  def("probe.input_wrappers_presence", "presence",
    ["keypress", "keyrelease", "keyclick", "mouse1click", "mouse1press", "mouse1release", "mouse2click", "mousemoveabs", "mousemoverel", "mousescroll"],
    250, `
local names = {"keypress","keyrelease","keyclick","keytap","mouse1click","mouse1press","mouse1release","mouse2click","mousemoveabs","mousemoverel","mousescroll"}
local found = {}
for _, n in ipairs(names) do if __resolve(n) ~= nil then found[#found + 1] = n end end
return { ok = #found > 0, detail = table.concat(found, ",") }
`, { cleanupNote: "none (typeof only; wrappers never invoked)" }),

  def("probe.hooks_presence", "presence",
    ["hookfunction", "hookfunc", "hookmetamethod", "getnamecallmethod"], 250, `
local hookFn = __resolve("hookfunction") or __resolve("hookfunc")
local mmFn = __resolve("hookmetamethod")
local anyHook = __isFn(hookFn) or __isFn(mmFn)
return { ok = anyHook, detail = "hookfunction=" .. __str(__isFn(hookFn)) .. ",hookmetamethod=" .. __str(__isFn(mmFn)) .. ",getnamecallmethod=" .. __str(__isFn(__resolve("getnamecallmethod"))) }
`, { cleanupNote: "n/a (nothing installed; presence only)" }),

  def("probe.fire_events_presence", "presence",
    ["firesignal", "fireclickdetector", "fireproximityprompt", "firetouchinterest"], 250, `
local found = {}
for _, n in ipairs({"firesignal","fireclickdetector","fireproximityprompt","firetouchinterest"}) do
  if __isFn(__resolve(n)) then found[#found + 1] = n end
end
return { ok = #found > 0, detail = table.concat(found, ",") }
`, { cleanupNote: "none (typeof only; nothing ever fired)" }),

  def("probe.throttled_enumeration_presence", "presence",
    ["getinstances", "getnilinstances", "getloadedmodules", "getrunningscripts"], 250, `
local parts = {}
local anyFound = false
for _, n in ipairs({"getinstances","getnilinstances","getloadedmodules","getrunningscripts"}) do
  local present = __isFn(__resolve(n))
  if present then anyFound = true end
  parts[#parts + 1] = n .. "=" .. __str(present)
end
return { ok = anyFound, detail = table.concat(parts, ",") }
`, { cleanupNote: "none (presence only, no enumeration)" }),

  def("probe.websocket_connect_typeof", "presence", ["WebSocket.connect", "WebSocket.new"], 250, `
local ws = __resolve("WebSocket")
local connectFn = nil
if type(ws) == "table" then connectFn = ws.connect or ws.new end
local present = __isFn(connectFn)
return { ok = present, detail = "WebSocket.connect=" .. __str(present) }
`, { cleanupNote: "none (typeof only; no connection opened)" }),

  def("probe.getconnections_typeof", "presence", ["getconnections"], 250, `
local present = __isFn(__resolve("getconnections"))
return { ok = present, detail = "getconnections=" .. __str(present) }
`, { cleanupNote: "none (typeof only; no connections enumerated)" }),

  def("probe.getgc_typeof", "presence", ["getgc", "filtergc"], 250, `
local parts = {}
local anyFound = false
for _, n in ipairs({"getgc","filtergc"}) do
  local present = __isFn(__resolve(n))
  if present then anyFound = true end
  parts[#parts + 1] = n .. "=" .. __str(present)
end
return { ok = anyFound, detail = table.concat(parts, ",") }
`, { cleanupNote: "none (typeof only; GC never walked)" }),

  def("probe.gethui_typeof", "presence", ["gethui"], 250, `
local fn = __resolve("gethui")
local present = __isFn(fn)
local ok, hui = false, nil
if present then ok, hui = pcall(fn) end
return { ok = present and ok and hui ~= nil, detail = "gethui=" .. __str(present) .. ",callable=" .. __str(ok and hui ~= nil) }
`, { cleanupNote: "none (identity call only; hui not mutated)" }),

  def("probe.saveinstance_typeof", "presence", ["saveinstance"], 250, `
local present = __isFn(__resolve("saveinstance"))
return { ok = present, detail = "saveinstance=" .. __str(present) }
`, { cleanupNote: "none (typeof only; nothing saved/exported)" }),

  def("probe.telemetry_sources", "presence", ["getfps", "getping", "gcinfo", "getmemoryusage"], 250, `
local found = {}
for _, n in ipairs({"getfps","getping","getmemoryusage"}) do
  if __isFn(__resolve(n)) then found[#found + 1] = n end
end
local hasGcinfo = false
do local ok, v = pcall(function() return gcinfo end) hasGcinfo = ok and __isFn(v) end
if hasGcinfo then found[#found + 1] = "gcinfo" end
return { ok = #found > 0, detail = table.concat(found, ",") }
`, { cleanupNote: "none (presence only; no telemetry sampled)" }),

  // -------------------------------------------------------- behavioral tier
  def("probe.http_bridge_health", "behavioral",
    ["request", "http_request", "http.request", "syn.request"], 3000, `
local BRIDGE_BASE = "%BRIDGE_URL%"
local fn, usedName = nil, nil
for _, cand in ipairs({"request", "http_request", "syn.request", "syn.http_request"}) do
  local f = __resolve(cand)
  if __isFn(f) then fn, usedName = f, cand break end
end
if fn == nil then return { ok = false, detail = "no_http_function" } end
local t0 = os.clock()
local ok, resp = pcall(fn, { Url = BRIDGE_BASE .. "/health", Method = "GET" })
local ms = math.floor((os.clock() - t0) * 1000)
if not ok or type(resp) ~= "table" then
  return { ok = false, detail = "http_error:" .. __str(resp) .. ":via=" .. __str(usedName) }
end
local bodyStr = resp.Body or resp.body or ""
local status = resp.Status or resp.StatusCode or resp.statusCode or 0
local pass = (status == 200) and type(bodyStr) == "string" and string.find(bodyStr, '"ok"%s*:%s*true') ~= nil
return { ok = pass, detail = "alias=" .. __str(usedName) .. ",status=" .. __str(status) .. ",ms=" .. ms }
`, { cleanupNote: "none (loopback GET /health is idempotent)" }),

  def("probe.crypt_base64", "behavioral",
    ["base64encode", "base64decode", "crypt.base64encode", "crypt.base64decode"], 500, `
local encFn = __resolve("base64encode") or __resolve("crypt.base64encode")
if not __isFn(encFn) then return { ok = false, detail = "no_base64encode" } end
local ok1, e = pcall(encFn, "Wave")
local decFn = __resolve("base64decode") or __resolve("crypt.base64decode")
local decOk, d = true, nil
if __isFn(decFn) then decOk, d = pcall(decFn, "V2F2ZQ==") end
local pass = ok1 and e == "V2F2ZQ==" and (not __isFn(decFn) or (decOk and d == "Wave"))
return { ok = pass and true or false, detail = "enc=" .. __str(e) .. ",dec=" .. (__isFn(decFn) and __str(d) or "no_decoder") }
`, { cleanupNote: "none" }),

  def("probe.crypt_roundtrip", "behavioral",
    ["crypt.encrypt", "crypt.decrypt", "crypt.generatekey"], 1500, `
local cryptT = __resolve("crypt")
if type(cryptT) ~= "table" or not __isFn(cryptT.encrypt) or not __isFn(cryptT.decrypt) or not __isFn(cryptT.generatekey) then
  return { ok = false, detail = "crypt_incomplete" }
end
local msg = "roblox-mcp-probe"
local ok, pass = pcall(function()
  local key = cryptT.generatekey()
  if type(key) ~= "string" or #key == 0 then return false end
  local ct, iv = cryptT.encrypt(msg, key)
  if type(ct) ~= "string" then return false end
  return cryptT.decrypt(ct, key, iv) == msg
end)
return { ok = ok and pass == true, detail = ok and __str(pass) or "roundtrip_threw" }
`, { cleanupNote: "none (key/ciphertext are locals, never persisted)" }),

  def("probe.crypt_hash", "behavioral", ["crypt.hash"], 500, `
local cryptT = __resolve("crypt")
if type(cryptT) ~= "table" or not __isFn(cryptT.hash) then return { ok = false, detail = "no_crypt_hash" } end
local ok, h = pcall(cryptT.hash, "Wave", "sha256")
if not ok or type(h) ~= "string" then return { ok = false, detail = "hash_failed" } end
local shapeOk = #h == 64 and string.match(h, "^[0-9a-fA-F]+$") ~= nil
return { ok = shapeOk, detail = "len=" .. #h }
`, { cleanupNote: "none" }),

  def("probe.lz4_roundtrip", "behavioral",
    ["lz4compress", "lz4decompress", "crypt.lz4compress", "crypt.lz4decompress"], 500, `
local cFn = __resolve("lz4compress") or __resolve("crypt.lz4compress")
local dFn = __resolve("lz4decompress") or __resolve("crypt.lz4decompress")
if not __isFn(cFn) or not __isFn(dFn) then return { ok = false, detail = "no_lz4" } end
local s = "hello hello hello"
local ok1, comp = pcall(cFn, s)
if not ok1 or type(comp) ~= "string" then return { ok = false, detail = "compress_failed" } end
local ok2, back = pcall(dFn, comp, #s)
return { ok = ok2 and back == s, detail = ok2 and type(back) or __str(back) }
`, { cleanupNote: "none" }),

  def("probe.loadstring", "behavioral", ["loadstring"], 500, `
if not __isFn(loadstring) then return { ok = false, detail = "no_loadstring" } end
local ok, f = pcall(loadstring, "return 1")
if not ok or not __isFn(f) then return { ok = false, detail = "compile_failed" } end
local okRun, v = pcall(f)
local okErr, bad, errMsg = pcall(loadstring, "return (")
local errContract = okErr and bad == nil and type(errMsg) == "string"
return { ok = okRun and v == 1 and errContract, detail = "v=" .. __str(v) .. ",errContract=" .. __str(errContract) }
`, { cleanupNote: "none (chunk function is a local, GC'd)" }),

  def("probe.cloneref_compareinstances", "behavioral", ["cloneref", "compareinstances"], 500, `
if not __isFn(cloneref) then return { ok = false, detail = "no_cloneref" } end
local i = Instance.new("Folder")
local ok, res = pcall(function()
  local c = cloneref(i)
  local refOk = c ~= i and c.Name == "Folder"
  local cmpOk = true
  if __isFn(compareinstances) then cmpOk = compareinstances(c, i) == true end
  return refOk and cmpOk
end)
pcall(function() i:Destroy() end)
return { ok = ok and res == true, detail = ok and __str(res) or "cloneref_threw" }
`, { cleanupNote: "i:Destroy() on all paths (unparented Folder)" }),

  def("probe.newcclosure_iscclosure", "behavioral", ["newcclosure", "iscclosure"], 500, `
if not __isFn(newcclosure) then return { ok = false, detail = "no_newcclosure" } end
local ok, f = pcall(newcclosure, function(n) return n + 1 end)
if not ok or f == nil then return { ok = false, detail = "wrap_failed" } end
local okCall, v = pcall(f, 1)
local isC = nil
if __isFn(iscclosure) then local o, r = pcall(iscclosure, f) if o then isC = r end end
return { ok = okCall and v == 2 and isC ~= false, detail = "v=" .. __str(v) .. ",iscclosure=" .. __str(isC) }
`, { cleanupNote: "none (local closure GC'd)" }),

  def("probe.checkcaller_isexecutorclosure", "behavioral", ["checkcaller", "isexecutorclosure"], 500, `
if not __isFn(checkcaller) then return { ok = false, detail = "no_checkcaller" } end
local ok, inExecutor = pcall(checkcaller)
local discriminates = nil
if __isFn(isexecutorclosure) then
  local ok1, a = pcall(isexecutorclosure, print)
  local ok2, b = pcall(isexecutorclosure, function() end)
  if ok1 and ok2 then discriminates = (a == false and b == true) end
end
return { ok = ok and inExecutor == true and discriminates ~= false, detail = "inExecutor=" .. __str(inExecutor) .. ",discriminates=" .. __str(discriminates) }
`, { cleanupNote: "none" }),

  def("probe.script_enumeration", "behavioral", ["getscripts"], 1000, `
if not __isFn(getscripts) then return { ok = false, detail = "no_getscripts" } end
local t0 = os.clock()
local ok, list = pcall(getscripts)
local ms = math.floor((os.clock() - t0) * 1000)
local count = (ok and type(list) == "table") and #list or -1
return { ok = ok and type(list) == "table", detail = "count=" .. count .. ",ms=" .. ms }
`, { cleanupNote: "none (read-only enumeration)" }),

  def("probe.decompile_first_script", "behavioral", ["decompile", "getscriptbytecode"], 5000, `
local dec = __resolve("decompile")
local bc = __resolve("getscriptbytecode")
if not __isFn(dec) and not __isFn(bc) then return { ok = false, detail = "no_decompile_or_bytecode" } end
local target = nil
local okList, list = pcall(function() return getscripts() end)
if okList and type(list) == "table" and #list > 0 then target = list[1] end
if target == nil then
  local okWalk, found = pcall(function()
    local n = 0
    for _, inst in ipairs(game:GetDescendants()) do
      n = n + 1
      if n > 5000 then break end
      local cn = inst.ClassName
      if cn == "LocalScript" or cn == "Script" then return inst end
    end
    return nil
  end)
  if okWalk then target = found end
end
if target == nil then return { ok = false, detail = "skipped_no_script_instance" } end
local fn = __isFn(dec) and dec or bc
local via = __isFn(dec) and "decompile" or "getscriptbytecode"
local t0 = os.clock()
local ok, src = pcall(fn, target)
local ms = math.floor((os.clock() - t0) * 1000)
if ok and type(src) == "string" and #src > 0 then
  return { ok = true, detail = "bytes=" .. #src .. ",ms=" .. ms .. ",via=" .. via }
end
return { ok = false, detail = "decompile_failed:" .. __str(src) .. ",ms=" .. ms }
`, { deepOnly: true, cleanupNote: "none (read-only; source only length-measured, never executed or stored)" }),

  def("probe.decompile_quality", "behavioral", ["decompile"], 250, `
local dec = __resolve("decompile")
if not __isFn(dec) then return { ok = false, detail = "no_decompile" } end
if not __isFn(loadstring) then return { ok = false, detail = "loadstring_unavailable" } end
local fixture = [[
local function f(a) return a + 1 end
local function g(...) return select('#', ...), ... end
local t = {1,2,3}
local t2 = {x=1,y=2}
local obj = setmetatable({v="hi"}, {__index=function(s) return s.v end})
for i=1,3 do t[i]=function() return i end end
local s = '\\104\\101\\108\\108\\111'
local c = string.char(104,101,108,108,111)
local p = game.Workspace.Part
local m = math.max(1,2)
local fm = string.format("%d", 42)
local e = getfenv()
e.x = 1
local a, b = g(1,2)
local n1 = 0/0
local n2 = 1/0
local n3 = -0
local n4 = 2^53+1
local n5 = 0x7fffffff
local function tail() return f(1) end
while true do
  if t then break else continue end
end
if obj then return f, g, tail end
]]
local okLoad, chunk = pcall(loadstring, fixture)
if not okLoad or not __isFn(chunk) then return { ok = false, detail = "loadstring_failed:" .. __str(chunk) } end
local ok, src = pcall(dec, chunk)
if not (ok and type(src) == "string" and #src > 0) then
  local okDump, dumped = pcall(function() return string.dump(chunk) end)
  if okDump and type(dumped) == "string" and #dumped > 0 then
    ok, src = pcall(dec, dumped)
  end
end
if not (ok and type(src) == "string" and #src > 0) then
  -- Strict executors accept only Instance/bytecode-string args (a function
  -- argument errors "Instance or bytecode string expected") and may lack
  -- string.dump: fall back to decompiling a real script instance.
  local instSrc = nil
  pcall(function()
    for _, s in ipairs(game:GetDescendants()) do
      if s:IsA("LocalScript") or s:IsA("Script") or s:IsA("ModuleScript") then
        local okI, r = pcall(dec, s)
        if okI and type(r) == "string" and #r > 0 then instSrc = r break end
      end
    end
  end)
  if instSrc ~= nil then
    return { ok = true, detail = "instance_fallback,srcLen=" .. #instSrc }
  end
end
if not (ok and type(src) == "string" and #src > 0) then
  return { ok = false, detail = "decompile_failed:" .. __str(src) }
end
local function has(needle) return string.find(src, needle, 1, true) ~= nil end
local bs = string.char(92)
local checks = {
  ["function"] = has("function"),
  loop = has("while") or has("repeat") or has("for "),
  conditional = has("if ") and has("then"),
  table = has("{"),
  stringLiteral = has('"') or has("'"),
  vararg = has("..."),
  upvalueCapture = string.find(src, "for", 1, true) ~= nil and string.find(src, "function", 1, true) ~= nil and string.find(src, "return%s+[%w_]+") ~= nil,
  metatable = has("setmetatable"),
  tailCall = string.find(src, "return%s+[%w_]+%s*%(") ~= nil,
  multret = string.find(src, "return%s+[%w_]+%s*%(%)") ~= nil or string.find(src, "local%s+[%w_]+%s*,%s*[%w_]+%s*=") ~= nil,
  environment = has("getfenv") or has("setfenv") or has("_ENV"),
  imports = has("game.") or has("math.") or has("string."),
  numbers = has("0/0") or has("1/0") or has("-0") or has("2^53") or string.find(src, "0x[0-9a-fA-F]+") ~= nil,
  stringEscape = string.find(src, bs .. "%d%d%d") ~= nil or has("string.char"),
}
local total, passed = 0, 0
for _, v in pairs(checks) do total = total + 1 if v then passed = passed + 1 end end
local score = total > 0 and (passed / total) or 0
return { ok = true, score = score, checks = checks, srcLen = #src, detail = "score=" .. __str(score) .. ",srcLen=" .. #src .. ",passed=" .. passed .. "/" .. total }
`, { deepOnly: true, cleanupNote: "none (fixture chunk is a local compiled by loadstring and only decompiled, never executed; source length/scores only, never stored)" }),

  def("probe.drawing_new_temp", "behavioral", ["Drawing.new", "isrenderobj"], 1000, `
local drawingT = __resolve("Drawing")
if type(drawingT) ~= "table" or not __isFn(drawingT.new) then return { ok = false, detail = "no_drawing" } end
local ok, d = pcall(drawingT.new, "Square")
if not ok or d == nil then return { ok = false, detail = "create_failed" } end
pcall(function() d.Visible = false end)
pcall(function() d.Size = Vector2.new(1, 1) end)
pcall(function() d.Position = Vector2.new(-100, -100) end)
local propsOk = false
pcall(function()
  local z = d.Size
  propsOk = typeof(z) == "Vector2" and z.X == 1 and z.Y == 1
end)
local renderOk = nil
local isr = __resolve("isrenderobj")
if __isFn(isr) then local okr, r = pcall(isr, d) renderOk = okr and r == true end
local cleaned = pcall(function() d:Remove() end)
if not cleaned then cleaned = pcall(function() d:Destroy() end) end
local pass = propsOk and cleaned and renderOk ~= false
return { ok = pass, detail = "propsOk=" .. __str(propsOk) .. ",isrenderobj=" .. __str(renderOk) .. ",cleaned=" .. __str(cleaned) }
`, { deepOnly: true, cleanupNote: "d:Remove() with d:Destroy() fallback; never cleardrawcache" }),

  def("probe.screenshot_capture", "behavioral", ["screenshot", "takescreenshot", "takesscreenshot"], 3000, `
local fn, usedName = nil, nil
for _, cand in ipairs({"takescreenshot","takesscreenshot","screenshot"}) do
  local f = __resolve(cand)
  if __isFn(f) then fn, usedName = f, cand break end
end
if fn == nil then return { ok = false, detail = "skipped_no_api" } end
local ok, out = pcall(fn)
local pass = ok and ((type(out) == "string" and #out > 0) or type(out) == "table")
return { ok = pass and true or false, detail = "via=" .. __str(usedName) .. ",type=" .. __str(type(out)) .. ",len=" .. __str(type(out) == "string" and #out or 0) }
`, { deepOnly: true, cleanupNote: "none (capture bytes are a local, measured by length/type only, never stored or written to clipboard)" }),
];

export const PROBE_BY_NAME: ReadonlyMap<string, ProbeDef> = new Map(PROBES.map((p) => [p.name, p]));
export const PRESENCE_PROBES: ProbeDef[] = PROBES.filter((p) => p.tier === "presence");
export const BEHAVIORAL_PROBES: ProbeDef[] = PROBES.filter((p) => p.tier === "behavioral");
