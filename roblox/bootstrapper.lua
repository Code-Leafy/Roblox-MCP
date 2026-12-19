--[[
  Roblox-MCP bootstrapper — the one-line loader.

  Copyright (c) 2026 Code-Leafy. MIT License.
  Project: https://github.com/Code-Leafy/Roblox-MCP

  QUICKSTART (compact — everything you need is in this file)
    1. Start the Roblox-MCP server on this PC (your MCP client config,
       or START.bat). It listens on http://127.0.0.1:8787 by default.
    2. In your executor, paste this ONE line and Execute:
         loadstring(game:HttpGet("https://raw.githubusercontent.com/Code-Leafy/Roblox-MCP/main/roblox/bootstrapper.lua"))()
    3. Done: the real loader (roblox/loader.lua) is fetched from your own
       bridge below, which embeds your port + token. Repeat step 2 once
       per game session.
    4. In your AI chat: executor_status -> executor_capabilities
       (scan first; gated tools stay locked until then).
    Docs: docs/TUTORIAL.md (beginners) · docs/GUIDE.md (setup) ·
          docs/reference.md (all 139 tools) · SECURITY.md (safety).

  WHY A BOOTSTRAPPER? The raw loader.lua on GitHub has NO bridge token
  (by design — secrets never live in the repo), so pasting it directly
  fails closed. This fetcher instead pulls the bridge-served copy from
  your own PC, which carries the correct token and port. If you changed
  ROBLOX_MCP_PORT, set getgenv().ROBLOX_MCP_BRIDGE_URL before pasting
  the one-liner, e.g. getgenv().ROBLOX_MCP_BRIDGE_URL = "http://127.0.0.1:8899"
]]

local BRIDGE_URL = "http://127.0.0.1:8787"
do
  local env = (getgenv and getgenv()) or {}
  if type(env.ROBLOX_MCP_BRIDGE_URL) == "string" and env.ROBLOX_MCP_BRIDGE_URL ~= "" then
    BRIDGE_URL = env.ROBLOX_MCP_BRIDGE_URL
  end
end
while string.sub(BRIDGE_URL, -1) == "/" do
  BRIDGE_URL = string.sub(BRIDGE_URL, 1, -2)
end

local function fetchLoader()
  local req = request or http_request or (syn and syn.request)
  if req then
    local ok, r = pcall(req, { Url = BRIDGE_URL .. "/loader.lua", Method = "GET", Headers = { Accept = "text/plain" } })
    if ok and r then
      local body = r.Body or r.body
      if type(body) == "string" and #body > 1000 then return body end
    end
  end
  local ok, b = pcall(function() return game:HttpGet(BRIDGE_URL .. "/loader.lua") end)
  if ok and type(b) == "string" and #b > 1000 then return b end
  return nil
end

local body = fetchLoader()
if not body then
  error("[roblox-mcp] bootstrapper: could not fetch the loader from " .. BRIDGE_URL ..
    " - is the Roblox-MCP server running on this PC? Start it (MCP client or START.bat), then run this again.")
end

-- Attribution watermark, fragment-assembled like the loader's (see
-- loader.lua header): printed output only, not security code.
local _attribution = table.concat({ "Roblox-MCP by Code-", "Leafy (MIT) - github.com/Code-", "Leafy/Roblox-MCP" })
if print then print("[roblox-mcp] " .. _attribution) end

local fn, cerr = loadstring(body)
if not fn then
  error("[roblox-mcp] bootstrapper: served loader failed to compile: " .. tostring(cerr))
end
return fn()
