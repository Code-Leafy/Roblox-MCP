// GENERATED FILE - DO NOT EDIT BY HAND.
// Source: research/deep-executors.json (47 executors).
// Regenerate (PowerShell, from repo root):
//   $gen | node --input-type=module   # where $gen is the inline generator script recorded in the swarm task for bead roblox-mcp-8bybl8-mxrz7as9e09:
//   reads research/deep-executors.json, maps {name,status?,uncScore?,suncScore?,uniqueFeatures[],apiGroups[]}, sorts by name (case-insensitive), writes this file.
// Pure data + pure lookups; no I/O, no network.
export const EXECUTOR_COMPAT_DATA: readonly ExecutorCompatEntry[] = [
  {
    "name": "Appleware",
    "status": "mobile",
    "uniqueFeatures": [
      "iOS Roblox executor (Appleware Executor v2.0.7 on applewareexecutor.org)",
      "executors.us.com: 92% sUNC iOS working"
    ],
    "apiGroups": [
      "Appleware: no public per-function reference found in fetched sources"
    ]
  },
  {
    "name": "Arceus X",
    "status": "mobile",
    "uniqueFeatures": [
      "Arceus X NEO on fandom: Level 8, UNC 100%, sUNC 80%, owner SPDM Team, spdmteam.com",
      "One of three Android executors with official rewrites (fandom trivia, alongside Delta X and CodeX)",
      "executors.us.com lists Arceus X 90% sUNC; rbx.lol: $7.47/month Android+iOS"
    ],
    "apiGroups": [
      "Arceus X: no public per-function reference found in fetched sources"
    ]
  },
  {
    "name": "Argon",
    "status": "unknown",
    "uniqueFeatures": [
      "Argon is a Minecraft executor that reimplements Roblox executor function names (UNC) wherever they mean something in Minecraft - a cross-game naming piggyback",
      "version() returns the Minecraft version; identifyexecutor() returns 'Argon'"
    ],
    "apiGroups": [
      "Executor functions (UNC-compatible names in Minecraft): identifyexecutor; version; request/http_request; WebSocket.connect (OnMessage/OnClose/Send/Close); queue_on_teleport; getrenv; getrunningscripts; toclipboard; setrbxclipboard; get_hidden_gui; getsynasset; consoleprint; http.request"
    ]
  },
  {
    "name": "Athena",
    "status": "active",
    "uncScore": 96,
    "suncScore": 100,
    "uniqueFeatures": [
      "Free key-system executor: sUNC 100% with 96% legacy UNC (WEAO)",
      "ScriptBlox: tied highest sUNC among updated Windows executors"
    ],
    "apiGroups": [
      "No public function reference fetched: WEAO: 96 UNC / 100 sUNC"
    ]
  },
  {
    "name": "AWP",
    "status": "unknown",
    "uniqueFeatures": [],
    "apiGroups": [
      "AWP: no public per-function reference found in fetched sources"
    ]
  },
  {
    "name": "Bunni",
    "status": "unknown",
    "uniqueFeatures": [
      "rbx.lol: Decompiler Yes, $1.99/day with 1-day free trial",
      "Not in WEAO snapshot"
    ],
    "apiGroups": [
      "Bunni: no public per-function reference found in fetched sources"
    ]
  },
  {
    "name": "Codex",
    "status": "mobile",
    "uniqueFeatures": [
      "Android executor by Furky; fandom: Level 8, UNC 98%, owner Furky, codex.lol",
      "rbx.lol: Decompiler Yes, Android $4.99/month; executors.us.com: 96% sUNC",
      "mxsynry/ExecStats: 'uses core technology from Arceus X' (claim)"
    ],
    "apiGroups": [
      "Codex: no public per-function reference found in fetched sources"
    ]
  },
  {
    "name": "Cryptic",
    "status": "unknown",
    "uniqueFeatures": [
      "Multi-platform paid listing on rbx.lol: Android/iOS/macOS/Windows with decompiler Yes on every platform",
      "executors.us.com: 82% sUNC Android"
    ],
    "apiGroups": [
      "Cryptic: no public per-function reference found in fetched sources"
    ]
  },
  {
    "name": "Delta",
    "status": "mobile",
    "uncScore": 99,
    "suncScore": 100,
    "uniqueFeatures": [
      "zstdcompress / zstddecompress (added 2.738) - Zstd compression alongside base64/lz4, unique in this survey",
      "getfunctionbytecode + dumpbytecode (found in Delta changelog; not in the 74-API catalog)",
      "Delta library with DeltaSignal / DeltaConnection / DeltaConnection fields (Wait support for getconnections)",
      "ProtoProxy, Stopwatch, Duration, Regex, LuaStateProxy, ActorProxy documented in changelog 2.729",
      "isconnectionenabled / setconnectionenabled / isluaconnection / iswaitingconnection / getconnectionthread / getconnectionfunction / isgamescriptconnection (connection introspection, iOS 10.50 changelog)",
      "raknet.desync + 'Verify Teleports' anti-scam setting; 'Anti AFK' setting; getmousepos; getsafedir",
      "Decompiler rewrite advertised '50x faster' (2.708); 'Delta headers' on rewritten WebSocket library (2.670)"
    ],
    "apiGroups": [
      "Actors: getactors; getallactors; getactorthreads; getactorfromthread; getactorstates; actor.runonactor; run_on_actor; create_comm_channel; get_comm_channel; checkparallel; get_current_actor; ActorProxy",
      "Luau states / proxies: getluastate; getgamestate; isactorstate; state.Execute; LuaStateProxy; ProtoProxy; Stopwatch; Duration",
      "Closures: hookfunction; hookproto; isprotohooked; restoreproto; setstackhidden; isnewcclosure; clonefunction; restorefunction; getfunctionhash; newcclosure",
      "Scripts: getfunctionbytecode; dumpbytecode; getscriptthread; isexecutorthread; getscriptfromthread; getscriptclosure; getsenv; decompile; getscriptbytecode",
      "Signals: getconnections; firesignal; DeltaConnection; DeltaSignal; getsignalargumentsinfo; getsignalwhitelist; isconnectionenabled; setconnectionenabled; isluaconnection; iswaitingconnection; getconnectionthread; getconnectionfunction; isgamescriptconnection; cansignalreplicate; replicatesignal",
      "Reflection: gethiddenproperties; getproperties; getbspval; getpcd; getrendersteppedlist; getsimulationradius; setsimulationradius; isnetworkowner; getproximitypromptduration; setproximitypromptduration",
      "Input: isrbxactive; getmousepos; keypress; keyrelease; keyclick; mouse1press; mouse1release; mouse1click; mouse2press; mouse2release; mouse2click; mousescroll; mousemoverel; mousemoveabs",
      "Filesystem: readfile; writefile; appendfile; listfiles; isfile; makefolder; getsafedir",
      "Encoding: base64encode/base64decode; zstdcompress; zstddecompress",
      "Network: request; WebSocket.connect (Delta headers); raknet.desync; raknet.is_enabled",
      "Drawing: Drawing.new; remade Drawing library",
      "oth: oth.hook; oth.unhook; oth.is_hook_thread; oth.get_original_thread; oth.get_root_callback",
      "Regex: Regex"
    ]
  },
  {
    "name": "Exoliner",
    "status": "unknown",
    "uniqueFeatures": [
      "rbx.lol: Windows, Decompiler No, $9.99 lifetime"
    ],
    "apiGroups": [
      "Exoliner: no public per-function reference found in fetched sources"
    ]
  },
  {
    "name": "Fluxus",
    "status": "unknown",
    "uniqueFeatures": [
      "is_fluxus_closure alias",
      "GitBook docs with library pages (Crypt, Drawing, Environment) and llms.txt index"
    ],
    "apiGroups": [
      "Environment functions (GitBook): getgenv; getrenv; getreg; getgc; identifyexecutor (single value 'Fluxus'); fireclickdetector; fireproximityprompt; firetouchinterest",
      "Libraries (GitBook llms.txt): Crypt; Drawing; Environment"
    ]
  },
  {
    "name": "Frost",
    "status": "active",
    "uniqueFeatures": [
      "MCP server: 'Let your AI tools read the game and run code' (vendor features list)",
      "Script hub searching ScriptBlox, Rscripts and more, with key-system filter and one-click run",
      "Auto-execute ('Runs your scripts on every inject'), Accounts, Versions panes, 11 themes, multi-instance",
      "Decompiler, one-press inject, keybinds, custom theme colours",
      "Vendor claim: 100% sUNC and 100% Myriad, $0, no key, 'No links and no checkpoints', 'No ads'",
      "Status endpoint https://api.projectfrost.live/status linked from footer"
    ],
    "apiGroups": [
      "No public per-function reference found: vendor claims 100% sUNC and 100% Myriad; no API page located"
    ]
  },
  {
    "name": "Hydrogen",
    "status": "unknown",
    "uniqueFeatures": [
      "Vendor claims 96% sUNC and 'industry-leading compatibility' (hydrogen.lat landing)",
      "rbx.lol: macOS $4.00/week 1d free, 97% 87/90 Apr 2025, Decompiler Yes",
      "Install via script in Terminal on macOS ('Install Hydrogen' = copy install script, run in Terminal)"
    ],
    "apiGroups": [
      "Hydrogen: no public per-function reference found in fetched sources"
    ]
  },
  {
    "name": "Isaeva",
    "status": "active",
    "uncScore": 99,
    "suncScore": 100,
    "uniqueFeatures": [
      "Docs are literally the sUNC reference (13 categories incl. WebSocket and Reflection) hosted at docs.isaeva.xyz - i.e. the vendor publishes the sUNC spec as its API docs",
      "WebSocket.connect listed as its own category; Reflection category covers thread identity + hidden properties",
      "No unique non-sUNC namespace found in docs index"
    ],
    "apiGroups": [
      "Closures: hookfunction; newcclosure; clonefunction",
      "Debug: debug.getconstants; debug.setupvalue",
      "Drawing: Drawing.new",
      "Encoding: base64encode; lz4compress",
      "Environment: getgenv; getrenv; getgc; filtergc; getreg",
      "Filesystem: readfile; writefile; makefolder",
      "Instances: getinstances; getnilinstances; gethui",
      "Metatable: getrawmetatable; setrawmetatable",
      "Miscellaneous: identifyexecutor; request",
      "Reflection: gethiddenproperty; sethiddenproperty; getthreadidentity; setthreadidentity",
      "Scripts: getscripts; getscriptbytecode; decompile",
      "Signals: firesignal; getconnections",
      "WebSocket: WebSocket.connect"
    ]
  },
  {
    "name": "KRNL",
    "status": "defunct",
    "uniqueFeatures": [
      "Single-value identifyexecutor() shim returning 'Krnl' (arity differs from sUNC's (name, version))",
      "is_krnl_closure / checkclosure aliases"
    ],
    "apiGroups": [
      "UNC categories (Archbee API Reference): closures; instances; metatable; misc; scripts",
      "Legacy init shim aliases (init_2.lua): http_request = request; hiddenUI = gethui; is_krnl_closure; getthreadidentity = getthreadcontext; checkclosure = iskrnlclosure"
    ]
  },
  {
    "name": "Lucid",
    "status": "active",
    "uncScore": 98,
    "suncScore": 96,
    "uniqueFeatures": [
      "Account manager: joins chosen accounts to the same server from a game ID",
      "Client picker: runs one script across every Roblox window you tick; multi-inject supported",
      "Built-in script hub and decompiler (cheatsupply / WEAO flags)"
    ],
    "apiGroups": [
      "No public function reference fetched: WEAO: 98 UNC / 96 sUNC"
    ]
  },
  {
    "name": "Luna",
    "status": "unknown",
    "uniqueFeatures": [
      "executors.us.com: 82% sUNC iOS"
    ],
    "apiGroups": [
      "Luna: no public per-function reference found in fetched sources"
    ]
  },
  {
    "name": "Lynx (formerly Cosmic)",
    "status": "active",
    "uncScore": 99,
    "suncScore": 100,
    "uniqueFeatures": [
      "Built-in own emulator: 'loads Lynx automatically the moment a game starts. There's no attach button' - vendor says only lifetime executor with its own emulator",
      "Auto-execute folder: a file dropped in a folder runs every time Lynx loads",
      "Drawing.new creates a drawing object OR shader resource",
      "Docs cover 0.749; renames from Cosmic (cheatsupply: 'renamed and rebuilt')",
      "cheatsupply: custom decompiler, custom saveinstance, full RakNet, ImGui and OTH libraries, unlimited multi-instance, script hub searching three script sites"
    ],
    "apiGroups": [
      "API reference sections (map): Closures (hookfunction...); Drawing (Drawing.new returns object or shader resource); guides: auto-execute, executing scripts"
    ]
  },
  {
    "name": "MacSploit",
    "status": "mac",
    "uncScore": 99,
    "suncScore": 100,
    "uniqueFeatures": [
      "macOS internal executor tracked by WEAO (mexecutor) with decompiler, multiInject and raknet flags",
      "Version tracks the Roblox client build (749.1)",
      "rbx.lol: 90 sUNC tests run (more than the 85/86 runs used for Windows executors in 2025)"
    ],
    "apiGroups": [
      "No public function reference fetched: rbx.lol: sUNC 100% 90/90 May 2025"
    ]
  },
  {
    "name": "Madium",
    "status": "active",
    "uncScore": 98,
    "suncScore": 100,
    "uniqueFeatures": [
      "Free key-system Windows executor with 100% sUNC, decompiler, multiInject, raknet (WEAO)",
      "Owner 'Olemad' (ScriptBlox)"
    ],
    "apiGroups": [
      "No public function reference fetched: WEAO: 98 UNC / 100 sUNC"
    ]
  },
  {
    "name": "Matrix",
    "status": "unknown",
    "uniqueFeatures": [
      "rbx.lol: Windows, $4.99 lifetime, Decompiler '-'",
      "WEAO lists 'Matrix Hub' only as an external (wexternal) - not a script executor"
    ],
    "apiGroups": [
      "Matrix: no public per-function reference found in fetched sources"
    ]
  },
  {
    "name": "Milkers",
    "status": "unknown",
    "uniqueFeatures": [
      "rbx.lol: free Windows, Decompiler Yes, no sUNC run"
    ],
    "apiGroups": [
      "Milkers: no public per-function reference found in fetched sources"
    ]
  },
  {
    "name": "Mystery",
    "status": "unknown",
    "uniqueFeatures": [],
    "apiGroups": [
      "Mystery: no public per-function reference found in fetched sources"
    ]
  },
  {
    "name": "Opiumware",
    "status": "mac",
    "uncScore": 99,
    "suncScore": 100,
    "uniqueFeatures": [
      "Free macOS executor with full 99 UNC / 100 sUNC, decompiler, multiInject, raknet per WEAO",
      "Owner credited as 'norby' (ScriptBlox)"
    ],
    "apiGroups": [
      "No public function reference fetched: WEAO: free macOS executor by norby"
    ]
  },
  {
    "name": "Potassium",
    "status": "active",
    "uncScore": 99,
    "suncScore": 100,
    "uniqueFeatures": [
      "Drawing Shader object type + DrawingImmediate.GetPaint (one-frame / retained paint API) - shared with Volt/Saiko class libraries, documented per-type",
      "PsmSignal.new / PsmConnection - Potassium's own userland signal class",
      "ProtoProxy and Regex libraries; Regex.new/Regex.Escape documented as first-class executor functions",
      "saveinstance( ) and getobjects(assetId) for Studio-opening dumps / catalogue asset loading",
      "getallthreads, getfflagtype, getbspval, getpcd, getrendersteppedlist, getproximitypromptduration/setproximitypromptduration",
      "Custom themes documented (theming/custom-themes, theming/reference) - UI theme reference is part of the docs",
      "Greenfield docs site (docs.potassium.pro, Mintlify) with per-function examples"
    ],
    "apiGroups": [
      "Actor Library: create_comm_channel; get_comm_channel; getactors; getactorthreads; getdeletedactors; is_parallel; run_on_actor; run_on_thread",
      "Cache Library: cache.invalidate; cache.iscached; cache.replace; cloneref; compareinstances",
      "Closure Library: checkcaller; clonefunction; getfunctionhash; isfunctionhooked; isnewcclosure; isourthread; newcclosure; newlclosure; restorefunction; setstackhidden",
      "Console Library: rconsoleclear; rconsolecreate; rconsoledestroy; rconsoleerror; rconsoleinfo; rconsoleinput; rconsoleprint; rconsolesettitle; rconsolewarn",
      "Crypt Library: crypt.base64encode; crypt.base64decode; crypt.encrypt; crypt.decrypt; crypt.hash; crypt.hmac; crypt.generatekey; crypt.generatebytes; crypt.lz4compress; crypt.lz4decompress; crypt.random",
      "Debug Library (+ProtoProxy): debug.getcallstack; debug.getconstants; debug.setconstants; debug.getproto; debug.getstack; debug.setstack; debug.getupvalues; debug.getsafeenv; ProtoProxy",
      "Drawing Library: Drawing.new; Drawing.Fonts; cleardrawcache; getrenderproperty; isrenderobj; setrenderproperty",
      "DrawingImmediate Library: DrawingImmediate.GetPaint; DrawingImmediate.* one-frame shapes",
      "Environment Library: filtergc; getgc; getgenv; getreg; getrenv; getsenv; gettenv",
      "FileSystem Library: appendfile; delfile; delfolder; dofile; isfile; isfolder; listfiles; loadfile; makefolder; readfile; writefile",
      "Input Library: isrbxactive; keypress; keyrelease; keytap; mouse1click; mouse2click; mousemoveabs; mousemoverel; mousescroll",
      "Instance Library: fireclickdetector; fireproximityprompt; firetouchinterest; getcallbackvalue; getcustomasset; gethui; getinstances; getnilinstances; getrendersteppedlist",
      "Oth Library: oth.hook; oth.unhook; oth.get_original_thread; oth.get_root_callback; oth.is_hook_thread",
      "Metatable Library: getnamecallmethod; getrawmetatable; hookmetamethod; isreadonly; makereadonly; makewritable; setnamecallmethod; setrawmetatable; setreadonly",
      "Miscellaneous Library: clearteleportqueue; getfpscap; getallthreads; gethwid; getfflag; getfflagtype; getobjects; httpget; identifyexecutor; messagebox; queueonteleport; request; saveinstance; setclipboard; setfflag; setfpscap; setrbxclipboard",
      "PsmSignal Library: PsmSignal.new; PsmConnection",
      "RakNet Library: raknet.add_send_hook; raknet.remove_send_hook; raknet.add_receive_hook; raknet.remove_receive_hook; raknet.send; RakNetPacket",
      "Reflection Library: getbspval; gethiddenproperties; gethiddenproperty; getpcd; getproperties; getproximitypromptduration; getsimulationradius; isnetworkowner; isscriptable; sethiddenproperty; setproximitypromptduration; setscriptable; setsimulationradius",
      "Regex Library: Regex.new; Regex.Escape",
      "Script Library: getloadedmodules; getrunningscripts; getscriptbytecode; getscriptclosure; getscriptfromthread; getscriptthread; getcallingscript; getscripthash; getscripts; getthreadidentity; setthreadidentity; dumpbytecode; decompile",
      "Signal Library: cansignalreplicate; firesignal; getconnection; getconnections; getsignalarguments; getsignalargumentsinfo; getsignalwhitelist; replicatesignal",
      "WebSocket Library: WebSocket.connect"
    ]
  },
  {
    "name": "ProtoSmasher",
    "status": "defunct",
    "uniqueFeatures": [
      "Early documented WebSocket API: WebSocket.new + ConnectToServer/Close callbacks (callback-style, unlike modern WebSocket.connect(event.Connection style))",
      "Image drawing documented with Uri + readonly Loaded + ScaleFactor (pre-UNC style Drawing.Image with URL)",
      "Window UI library (SameLine, Remove) embedded in executor API docs"
    ],
    "apiGroups": [
      "WebSocket: WebSocket.new(url); OnMessage/OnConnect/OnClose/OnFail callbacks; ConnectToServer(); Close(code, reason); Status",
      "Drawing: Line; Text (TextBounds readonly, Uri image, Loaded, ScaleFactor); Circle; Triangle; Quad; Remove()",
      "Window: Window functions / SameLine / Remove"
    ]
  },
  {
    "name": "RbxCli",
    "status": "unknown",
    "uniqueFeatures": [
      "rbx.lol: Windows, Decompiler Yes, $3.99/week"
    ],
    "apiGroups": [
      "RbxCli: no public per-function reference found in fetched sources"
    ]
  },
  {
    "name": "Real",
    "status": "active",
    "uncScore": 99,
    "suncScore": 100,
    "uniqueFeatures": [
      "Independent full-stack reverse (clubhouseac.com, 2026-07-12): UI ships three .d.luau declaration files for Monaco autocomplete; 87 of 105 probed functions found in Real.dll",
      "Declares newlclosure, replaceclosure, isourclosure, iscclosure/islclosure, getfunctionhash, debug.profilebegin/end, dofile, getclipboard, syn_request",
      "Drawing includes Font type; WebSocket.connect present",
      "Free with key; decompiler + multiInject + raknake flags on WEAO (99 UNC / 100 sUNC)"
    ],
    "apiGroups": [
      "Identity: identifyexecutor; getexecutorname",
      "Environment: getgc(includeTables); getgenv; getreg; getrenv; getsenv; filtergc",
      "Closures: checkcaller; clonefunction; hookfunction; hookmetamethod; newcclosure; newlclosure; restorefunction; replaceclosure; iscclosure; islclosure; isexecutorclosure; isourclosure; getfunctionhash",
      "Debug: debug.getconstant(s); getproto(s); getstack; getupvalue(s); setconstant; setstack; setupvalue; traceback; profilebegin/end; getinfo",
      "Instances: getinstances; getnilinstances; getconnections; firesignal; firetouchinterest; fireproximityprompt; fireclickdetector; cloneref; compareinstances; gethiddenproperty; sethiddenproperty; getproperties",
      "Metatables: getrawmetatable; setrawmetatable; setreadonly; isreadonly; getnamecallmethod; setnamecallmethod",
      "Scripts: getscripts; getloadedmodules; getcallingscript; decompile; getcallbackvalue",
      "Filesystem: readfile; writefile; appendfile; isfile; isfolder; listfiles; makefolder; delfile; delfolder; loadfile; dofile; getcustomasset",
      "Input: keypress; keyrelease; mouse1click; mouse2click; mousescroll; mousemoverel; mousemoveabs",
      "Clipboard: setclipboard; getclipboard",
      "Network: request; http_request; syn_request; WebSocket.connect",
      "Drawing: Drawing.new(Line, Text, Image, Circle, Square, Triangle, Quad, Font); cleardrawcache; isrenderobj; getrenderproperty; setrenderproperty",
      "Encoding: base64encode/decode; lz4compress/decompress; crypt.hash; crypt.encrypt/decrypt; crypt.generatebytes/generatekey",
      "Console: rconsoleprint; rconsoleinfo; rconsolewarn; rconsoleerr; rconsoleclear; rconsolename; rconsoleinput",
      "Compat: syn.request; getsynasset; queue_on_teleport; clearqueueonteleport"
    ]
  },
  {
    "name": "Ronix",
    "status": "unknown",
    "uniqueFeatures": [
      "executors.us.com: 88% sUNC, Windows+Android",
      "fandom: Level 8, UNC 99%, owner rangeronver, distributed via wearedevs.com already"
    ],
    "apiGroups": [
      "Ronix: no public per-function reference found in fetched sources"
    ]
  },
  {
    "name": "Saiko",
    "status": "unknown",
    "uniqueFeatures": [
      "Shader / RenderTarget / Texture / Sampler / ShaderPass / DrawFont classes: Direct3D 11 effects, RTX lighting, DLSS 5 neural rendering, frame generation, custom HLSL shaders (vendor doc wording)",
      "10 documented classes: DrawFont, DrawingImmediate, LuaStateProxy, RakNetPacket, Regex, RenderTarget, Sampler, Shader, ShaderPass, Texture",
      "Custom UI mode: start Saiko with no window, drive it from your own program over command line or a local WebSocket protocol (/docs/custom-ui, /docs/custom-ui/websocket)",
      "allow_blocked_methods (specific to Saiko docs), verity, saveplace, get_process_identifier, getfflagtype",
      "hookproto / isprotohooked / restoreproto / trampoline_call / setstackhidden / isnewcclosure / isourthread / newlclosure",
      "getdeletedactors, getactorstates, getgamestate, getluastate, on_actor_state_created (deep parallel-Luau surface)",
      "DrawingImmediate one-frame API incl. FilledRectangle (rounded corners), OutlinedText, GetPaint"
    ],
    "apiGroups": [
      "Actors: getactors; getactorstates; getactorthreads; getdeletedactors; getgamestate; getluastate; run_on_actor; run_on_thread; create_comm_channel; is_parallel; on_actor_state_created",
      "Bit: bit.band; bit.bor; bit.bxor; bit.rol; bit.ror; bit.bswap; bit.tobit; bit.tohex",
      "Cache: cache.invalidate; cache.iscached; cache.replace; getinstancecache",
      "Closures: hookfunction; hookmetamethod; hookproto; restoreproto; isprotohooked; clonefunction; newcclosure; newlclosure; trampoline_call; setstackhidden; isnewcclosure; isourthread",
      "Crypt: crypt.encrypt; crypt.decrypt; crypt.hash; crypt.hmac; crypt.generatekey; crypt.generatebytes; crypt.random",
      "Debug: debug.getcallstack; debug.getconstants; debug.setconstant; debug.setinfo; debug.setname; debug.getsafeenv; debug.setsafeenv; debug.getproto(s); debug.getstack/setstack",
      "Drawing: Drawing.new; Drawing.Fonts; DrawingImmediate.Line; DrawingImmediate.Rectangle; DrawingImmediate.FilledRectangle; DrawingImmediate.OutlinedText; DrawingImmediate.GetPaint; DrawFont.Register; getrenderproperty; setrenderproperty; cleardrawcache",
      "Encoding: base64encode; base64decode; lz4compress; lz4decompress",
      "Environment: getgenv; getrenv; gettenv; getreg; getgc; filtergc; getallthreads; isexecutorthread",
      "External: messagebox; rconsoleprint; rconsoleinfo; rconsolewarn; rconsoleerr; rconsoleinput; rconsoleclear; rconsoletoggle; rconsoletop; rconsoleshow; rconsolehide; rconsolehidden; rconsolename",
      "FileDialog: openfiledialog; openfilesdialog; openfolderdialog; savefiledialog",
      "Filesystem: readfile; writefile; appendfile; loadfile; listfiles; isfile; isfolder; makefolder; delfile; delfolder; getcustomasset",
      "Input: keypress; keyrelease; keyclick; mouse1click; mousemoveabs; isrbxactive; setclipboard; setrbxclipboard",
      "Instances: getinstances; getnilinstances; gethui; getcallbackvalue; saveinstance; getproximitypromptduration; setproximitypromptduration; fireclickdetector; fireproximityprompt; firetouchinterest",
      "Metatable: getrawmetatable; setrawmetatable; isreadonly; makereadonly; setreadonly; iswritable; getnamecallmethod",
      "Miscellaneous: allow_blocked_methods; clearqueueonteleport; get_process_identifier; getfflag; getfflagtype; getfpscap; setfpscap; identifyexecutor; queueonteleport; request; saveplace; setfflag; verity",
      "OTH: oth.hook; oth.unhook; oth.get_root_callback; oth.is_hook_thread; oth.get_original_thread",
      "RakNet: raknet.add_send_hook; raknet.add_receive_hook; raknet.remove_send_hook; raknet.remove_receive_hook; raknet.send; raknet.is_enabled",
      "Regex: Regex.new; Regex.Escape",
      "Reflection: gethiddenproperty; gethiddenproperties; getproperties; getbspval; getpcd; getsimulationradius; setsimulationradius; getthreadidentity; setthreadidentity; getrendersteppedlist; isnetworkowner",
      "Scripts: getscripts; getrunningscripts; getloadedmodules; getmodules; getscriptbytecode; getfunctionbytecode; dumpbytecode; decompile; getscriptthread; getscriptfromthread; getsenv; require",
      "Signals: firesignal; getconnections; getconnection; replicatesignal; cansignalreplicate; getsignalarguments; getsignalargumentsinfo; getsignalwhitelist; Signal.new",
      "WebSocket: WebSocket.connect; WebSocket"
    ]
  },
  {
    "name": "Seliware",
    "status": "active",
    "uncScore": 99,
    "suncScore": 100,
    "uniqueFeatures": [
      "Hidden from WEAO frontend (hidden:true) but API returns full data",
      "rbx.lol: 100% 86/86 Apr 2026, $3.99/week, decompiler"
    ],
    "apiGroups": [
      "No public function reference fetched: WEAO (hidden): 99 UNC / 100 sUNC"
    ]
  },
  {
    "name": "SirHurt",
    "status": "active",
    "uncScore": 99,
    "suncScore": 100,
    "uniqueFeatures": [
      "Long-running paid Windows executor (v5.485); decompiler, multiInject, raknet; owner 'spook' (ScriptBlox)"
    ],
    "apiGroups": [
      "No public function reference fetched: WEAO: 99 UNC / 100 sUNC"
    ]
  },
  {
    "name": "Solara",
    "status": "active",
    "uncScore": 66,
    "suncScore": 59,
    "uniqueFeatures": [
      "Docs size: 121 functions; marks some functions 'compatibility' (kept so older scripts keep working; behaviour may not match the same name in other executors)",
      "WEAO: decompiler=true and multiInject=true for a free executor; keyless",
      "Ad-supported free distribution (ScriptBlox description: 'free external Windows script executor ... No key system, only advertisements to download the bootstrapper/portable download')"
    ],
    "apiGroups": [
      "All (121 functions, JS-rendered): (per-function list not retrievable as static text - page loads the reference client-side)"
    ]
  },
  {
    "name": "Swift",
    "status": "unknown",
    "uniqueFeatures": [
      "executors.us.com lists Swift: platforms Windows+Android+iOS, sUNC '-' (no score published)"
    ],
    "apiGroups": [
      "Swift: no public per-function reference found in fetched sources"
    ]
  },
  {
    "name": "Synapse X (legacy)",
    "status": "defunct",
    "uniqueFeatures": [
      "Origin of the syn.* namespace that compat shims imitate: syn.request, syn.write_clipboard, syn.queue_on_teleport, syn.protectgui, syn.threadidentity",
      "syn.getauroraservice, syn.killprocess, syn.toastnotification - Synapse-only declared functions listed on rbx.lol"
    ],
    "apiGroups": [
      "syn.* custom Lua library: syn.request; syn.http_request; syn.write_clipboard; syn.queue_on_teleport; syn.protectgui/protect_gui; syn.unprotectgui; syn.threadidentity; syn.getauroraservice; syn.killprocess; syn.toastnotification",
      "Hooking functions: hookfunction; newcclosure; hookmetamethod; checkcaller; getnamecallmethod",
      "syn.crypt.* (legacy): syn.crypt.base64.*; syn.crypt.encrypt/decrypt; syn.crypt.hash"
    ]
  },
  {
    "name": "Synapse Z",
    "status": "active",
    "uncScore": 99,
    "suncScore": 98,
    "uniqueFeatures": [
      "Modern successor brand to Synapse (site z.synapse.do), separate product from legacy Synapse X",
      "Paid only ($3.99/week); decompiler + multiInject + raknet flags"
    ],
    "apiGroups": [
      "No public function reference fetched: WEAO: 99 UNC / 98 sUNC, decompiler, multiInject, raknet"
    ]
  },
  {
    "name": "Tomato",
    "status": "unknown",
    "suncScore": 42,
    "uniqueFeatures": [
      "rbx.lol: sUNC 42% 36/86 Apr 2026, Decompiler No"
    ],
    "apiGroups": [
      "Tomato: no public per-function reference found in fetched sources"
    ]
  },
  {
    "name": "Trigon Evo",
    "status": "mobile",
    "uniqueFeatures": [
      "Free Android executor with an overlay Trigon logo on the edge of the screen while playing",
      "APK includes a Luau script editor, a console and a script browser in one panel",
      "Key system: free key that lasts 6 hours (not keyless) per vendor guide"
    ],
    "apiGroups": [
      "Trigon Evo: no public per-function reference found in fetched sources"
    ]
  },
  {
    "name": "Vega X",
    "status": "mobile",
    "uncScore": 98,
    "suncScore": 98,
    "uniqueFeatures": [
      "Android executor with 98/98 legacy UNC+sUNC and decompiler (WEAO)",
      "Fandom: Level 8, owner '1 F0', vegax.gg, 98% UNC",
      "rbx.lol: $4.99/month 2d free (price surface differs from WEAO free-key)"
    ],
    "apiGroups": [
      "No public function reference fetched: WEAO: 98 UNC / 98 sUNC"
    ]
  },
  {
    "name": "Velocity",
    "status": "active",
    "uncScore": 99,
    "suncScore": 100,
    "uniqueFeatures": [
      "RakNet group with 34 functions: physics-replication suppression + per-ID rules (largest RakNet surface in this survey)",
      "Signal.new described as a pure C++ userland signal implementation",
      "Basic Signal.new is NOT sUNC - it is a custom class",
      "OTH variant: stack multiple hooks on a single C closure; later hooks can chain into earlier hooks",
      "Native D3D11 overlay Drawing renderer; AES-256 crypt; LuaJIT-compatible bit.*",
      "File dialogs (4) and Window focus-state function documented as own groups"
    ],
    "apiGroups": [
      "Environment: identifyexecutor; gethwid; thread capabilities; fast flags; sandboxed globals; script loading",
      "File system: readfile; writefile; listfiles",
      "File dialogs: open/save dialogs",
      "Console: rconsole*",
      "Debug: debug.* plus top-level globals",
      "Closures: hookfunction; callstack inspection",
      "Instance: getinstances incl hidden services + nil-parent",
      "Script: script bytecode, environments, hidden properties, enumeration",
      "Metatable: raw metatable, readonly toggle, namecall introspection",
      "Signal: firesignal; Signal.new (pure C++ userland); getconnections",
      "Actor: cross-VM actors",
      "Garbage collector: getgc; filtergc",
      "Crypt: Base64; AES-256; SHA/MD5; HMAC; LZ4",
      "Bit: LuaJIT-compatible bit.*",
      "HTTP: request; http helpers",
      "Input: OS-level mouse/keyboard",
      "Drawing: native D3D11 overlay renderer",
      "Window: focus state",
      "Cache: instance-cache manipulation",
      "Compression: lz4compress/lz4decompress",
      "RakNet: observe/modify/block/patch/send packets; physics-replication suppression; per-ID rules",
      "WebSocket: WebSocket.connect (yielding client wrapping Roblox WebSocketService)",
      "OTH: stack multiple hooks on a single C closure (chain into earlier hooks)"
    ]
  },
  {
    "name": "Vitrum",
    "status": "active",
    "uniqueFeatures": [
      "takescreenshot() -> PNG bytes of the game window (Drawing objects excluded) - rare screenshot API",
      "worldtoscreen(worldPos) - converts a 3D world position to the screen coordinates Drawing uses",
      "getfps() (30-frame average), getping(), getmemoryusage() (MB) - client telemetry functions",
      "Native file dialogs: openfiledialog, openfilesdialog, openfolderdialog, savefiledialog (all return nil on cancel)",
      "Drawing.new('Shader') + shader:Create + getshader() (HLSL pixel shader drawn over the game)",
      "game:HttpGet / game:HttpPost / game:GetObjects documented as executor-overridden network functions",
      "dofile(), saveinstance(), queue_on_teleport + clear_teleport_queue (new sUNC spelling)",
      "Guides for multi-client ('Several clients' - pick which Roblox client a script runs on), attach-and-execute, shortcuts, folders, output tagging",
      "Ships on both Windows and macOS from one vendor (vitrum.cc); sUNC-docs-style reference with 206 functions"
    ],
    "apiGroups": [
      "Environment: getgenv; getrenv; getgc; filtergc; getreg; getthreadidentity; setthreadidentity",
      "Closures: hookfunction; hookmetamethod; newcclosure; clonefunction; checkcaller; getcallingscript",
      "Metatables: getrawmetatable; setrawmetatable; setreadonly; getnamecallmethod",
      "Debug: debug.getconstants; debug.setconstants; debug.getupvalues; debug.getprotos; debug.getstack",
      "Scripts: getscripts; getrunningscripts; getloadedmodules; getscriptbytecode; decompile; loadstring",
      "Instances: getinstances; getnilinstances; gethui; cloneref; firesignal; firetouchinterest; setthreadidentity",
      "Actors: actor.getactors; actor.runonactor; getactors",
      "Signals: getconnections; firesignal; fireclickdetector; fireproximityprompt",
      "Cache: cache.invalidate; cache.iscached; cache.replace",
      "Filesystem: readfile; writefile; appendfile; loadfile; dofile; listfiles; getcustomasset; saveinstance; openfiledialog; openfilesdialog; openfolderdialog; savefiledialog",
      "Network: request; HttpGet; game:HttpGet; game:HttpPost; game:GetObjects; queue_on_teleport; clear_teleport_queue; WebSocket.connect",
      "Crypt: crypt.* hashing/encryption; base64; lz4",
      "Input: keypress; keyrelease; keyclick; mouse1click; mousemoveabs; isrbxactive",
      "System: setclipboard; getclipboard; messagebox; takescreenshot; worldtoscreen; getfps; getping; getmemoryusage; getfpscap; setfpscap",
      "Console: rconsoleprint; console.print twin",
      "Drawing: Drawing.new; Line; Square; Circle; Triangle; Quad; Text; Image; Shader; shader:Create; getshader; drawing:Remove",
      "RakNet: raknet capture/filter/send; raknet.start"
    ]
  },
  {
    "name": "Volcano",
    "status": "active",
    "uncScore": 99,
    "suncScore": 96,
    "uniqueFeatures": [
      "Free key-system Windows executor; decompiler=true but multiInject=false in WEAO"
    ],
    "apiGroups": [
      "No public function reference fetched: WEAO: 99 UNC / 96 sUNC"
    ]
  },
  {
    "name": "Volt",
    "status": "active",
    "uncScore": 99,
    "suncScore": 100,
    "uniqueFeatures": [
      "Built-in MCP server: local Model Context Protocol endpoint (stdio `volt mcp stdio` or Streamable HTTP with bearer token) exposing list_instances, get_game_info, take_screenshot, read_console; access levels Safe/Balanced/Full/Custom; per-skill scoping (rbx-docs-search, volt-docs-search)",
      "CLI & SDK: `volt` terminal CLI and SDK to launch games, follow logs, monitor instances (own docs section /docs/sdk)",
      "Account Manager: launch multiple Roblox accounts on Windows and see per-game CPU/memory (own docs page /docs/account-manager)",
      "VoltSignal userland signal class (new/Connect/Fire/Once/Wait) + VoltConnection.Disconnect",
      "LuaStateProxy / state.Execute / getgamestate / getluastate / getactorstates - first-class handle on separate Luau states and actor workers (own docs section)",
      "hookproto/restoreproto/isprotohooked (hook a nested proto without touching the outer function); trampoline_call",
      "Bit library (16 LuaJIT-style functions) - only Volt among rbx.lol-tracked executors documents bit.*",
      "Full oth.* C-hook library plus RakNet packet hooks (docs section /docs/raknet)",
      "Documented Decompiler page (/docs/decompiler) and built-in decompiler"
    ],
    "apiGroups": [
      "Closures: hookfunction; hookproto; isprotohooked; restoreproto; clonefunction; newcclosure; newlclosure; trampoline_call; getfunctionhash; isnewcclosure; setstackhidden",
      "Debug: debug.getconstants; debug.setconstants; debug.getproto(s); debug.getstack/setstack; debug.getupvalues/setupvalue; debug.getcallstack",
      "Reflection: gethiddenproperty; sethiddenproperty; gethiddenproperties; getproperties; getbspval; getpcd; getproximitypromptduration; setproximitypromptduration; getthreadidentity; setthreadidentity; getsimulationradius; setsimulationradius; getrendersteppedlist",
      "Metatable: getrawmetatable; setrawmetatable; setreadonly; setnamecallmethod; getnamecallmethod",
      "Environment: getgenv; getrenv; getsenv; gettenv; getgc; filtergc; getreg; getallthreads; decompile",
      "Bit: bit.band; bit.bor; bit.bxor; bit.lshift; bit.rshift; bit.rol; bit.ror; bit.bswap; bit.tobit; bit.tohex",
      "Scripts: getscripts; getrunningscripts; getloadedmodules; getscriptbytecode; getscriptclosure; getscripthash; getscriptfromthread; getfunctionbytecode",
      "LuaStateProxy: LuaStateProxy.new; state.Execute; id; isactorstate; event; getluastate; getgamestate",
      "oth: oth.hook; oth.unhook; oth.getoriginalthread; oth.getrootcallback; oth.ishookthread",
      "Instances: getinstances; getnilinstances; getinstancecache; cloneref; compareinstances",
      "Cache: cache.invalidate; cache.iscached; cache.replace",
      "Signals: firesignal; getconnections; replicatesignal; cansignalreplicate; fireclickdetector; fireproximityprompt; firetouchinterest; getsignalarguments",
      "VoltSignal: VoltSignal.new; VoltSignal.Connect; VoltSignal.Fire; VoltSignal.Once; VoltSignal.Wait; VoltConnection.Disconnect",
      "Actors: actor.getactors; actor.runonactor; actor.getactorthreads; on_actor_state_created; getactorstates; getdeletedactors",
      "Filesystem: readfile; writefile; appendfile; listfiles; isfile; makefolder; loadfile; delfile",
      "Input: keypress; keyrelease; keytap; mouse1click; mousemoveabs; mousemoverel; mousescroll",
      "Console: rconsoleprint; rconsoleinfo; rconsolewarn; rconsoleerr",
      "Crypt: crypt.encrypt; crypt.decrypt; crypt.hash; crypt.hmac; crypt.derivekey; crypt.seal; crypt.sign; crypt.hexencode",
      "Encoding: base64encode; base64decode; lz4compress; lz4decompress",
      "Miscellaneous: identifyexecutor; messagebox; saveinstance; saveplace; setrbxclipboard; setfflag; setfpscap; get_process_identifier; queueonteleport; clearqueueonteleport",
      "Drawing: Drawing.new; Drawing.Fonts; DrawingImmediate.* (one-frame shapes); drawfont; cleardrawcache; setrenderproperty",
      "WebSocket: WebSocket.connect; onmessage; onclose; WebSocket.Send; WebSocket.Close",
      "Net / RakNet: raknet.add_send_hook; raknet.add_receive_hook; raknet.send; raknet.is_enabled; RakNetPacket:Block; RakNetPacket:SetData"
    ]
  },
  {
    "name": "Wave",
    "status": "active",
    "uncScore": 99,
    "suncScore": 100,
    "uniqueFeatures": [
      "getteleportqueue() - lists code queued for the next teleport (inverse of queueonteleport; not in sUNC)",
      "executescript(source) - runs Luau through the executor; getclipboard() and setrbxclipboard() companions",
      "newlclosure - wrap a function as a Luau closure; islineinfo; isunhookable/makeunhookable; isfunctionhooked",
      "defersignal (fires signal connections on next frame); replicatesignal/cansignalreplicate (server-visible signals)",
      "Async filesystem: writefileasync / appendfileasync / loadfileasync",
      "Legacy crypt.* kept in full alongside sUNC base64*/lz4* globals (encrypt/decrypt/hash/hmac/generatekey/generatebytes/lz4compress)",
      "Setsimulationradius/getsimulationradius/isnetworkowner; getfflag/setfflag; isluau; require(module|string)",
      "Vendor claims 86/86 sUNC on its benchmarks page (claim, not independent)"
    ],
    "apiGroups": [
      "Cache & References: cache.invalidate; cache.iscached; cache.replace; cloneref; compareinstances",
      "Closures: hookfunction; restorefunction; clonefunction; newlclosure; getfunctionhash; islineinfo; isunhookable; makeunhookable; isfunctionhooked",
      "Crypt & Encoding: crypt.encrypt; crypt.decrypt; crypt.hash; crypt.hmac; crypt.base64encode; crypt.base64.encode; base64.encode; lz4compress",
      "Console: rconsoleprint; rconsoledebug; rconsolewarn; rconsoleinput; rconsolesettitle; rconsolehide",
      "Debug: debug.getconstant; debug.setconstant; debug.getproto; debug.getstack; debug.setstack; debug.getregistry; sethiddenstack",
      "Drawing: Drawing.new; cleardrawcache; getrenderproperty; isrenderproperty; setrenderproperty",
      "Filesystem: readfile; writefile; appendfile; dofile; writefileasync; appendfileasync; loadfileasync",
      "Input: isrbxactive; keypress; keyrelease; keyclick; mouse1click; mousemoveabs; mousescroll",
      "Instances, Signals & Reflection: getinstances; getnilinstances; firesignal; defersignal; getconnections; getcallbackvalue; replicatesignal; cansignalreplicate; gethiddenproperty; setsimulationradius; isnetworkowner",
      "Metatables: hookmetamethod; getrawmetatable; setrawmetatable; setreadonly; setnamecallmethod; makewriteable",
      "HTTP & WebSocket: request; http.request; httpget; httppost; WebSocket.connect",
      "Scripts & Environment: getscripts; getrunningscripts; getloadedmodules; ismoduleloaded; iscorescript; setcorescript; getscriptfromthread; getthreadcontext; setthreadcontext; getgc; filtergc; decompile; gettenv",
      "Miscellaneous: identifyexecutor; messagebox; executescript; queueonteleport; getteleportqueue; clearteleportqueue; setrbxclipboard; getclipboard; setfpscap; getfflag; setfflag; require; isluau; gethwid",
      "Actors: actor.getactors; actor.getactorthreads; actor.runonactor; actor.runonthread; actor.createcommchannel; actor.getcommchannel; checkparallel",
      "OTH: oth.hook; oth.unhook; oth.getrootcallback; oth.ishookthread; oth.getoriginalthread"
    ]
  },
  {
    "name": "Xeno",
    "status": "active",
    "uncScore": 84,
    "suncScore": 40,
    "uniqueFeatures": [
      "External executor written entirely in C++ for the web version of Roblox (GitHub repo description)",
      "Free, multiInject + decompiler flags on WEAO despite low sUNC",
      "Sources on GitHub: tyronetheqt/Xeno (open source repo)"
    ],
    "apiGroups": [
      "No public function reference fetched (GitHub repo only): rbx.lol/Xeno sUNC 41% 35/86 Mar 2026"
    ]
  },
  {
    "name": "Yerba",
    "status": "unknown",
    "uniqueFeatures": [
      "rbx.lol: Decompiler Yes, $9.99 lifetime"
    ],
    "apiGroups": [
      "Yerba: no public per-function reference found in fetched sources"
    ]
  },
  {
    "name": "Yub-X",
    "status": "unknown",
    "uniqueFeatures": [
      "rbx.lol: listed Windows, free, no decompiler flag, no sUNC run"
    ],
    "apiGroups": [
      "Yub-X: no public per-function reference found in fetched sources"
    ]
  }
];

export interface ExecutorCompatEntry {
  name: string;
  status?: string;
  uncScore?: number;
  suncScore?: number;
  uniqueFeatures: string[];
  /** Flattened apiGroups text ("Group: example; example") from research/deep-executors.json. */
  apiGroups: string[];
}

export interface CompatSummary {
  total: number;
  byStatus: Record<string, number>;
}

function cloneEntry(e: ExecutorCompatEntry): ExecutorCompatEntry {
  const out: ExecutorCompatEntry = { name: e.name, uniqueFeatures: [...e.uniqueFeatures], apiGroups: [...e.apiGroups] };
  if (e.status !== undefined) out.status = e.status;
  if (e.uncScore !== undefined) out.uncScore = e.uncScore;
  if (e.suncScore !== undefined) out.suncScore = e.suncScore;
  return out;
}

/** All executors, deterministic name-sorted (case-insensitive). Copies. */
export function listExecutors(): ExecutorCompatEntry[] {
  return EXECUTOR_COMPAT_DATA.map(cloneEntry);
}

/** Case-insensitive exact-name lookup. Returns a copy, or undefined. */
export function compatFor(name: string): ExecutorCompatEntry | undefined {
  if (typeof name !== "string") return undefined;
  const needle = name.trim().toLowerCase();
  if (needle.length === 0) return undefined;
  const hit = EXECUTOR_COMPAT_DATA.find((e) => e.name.toLowerCase() === needle);
  return hit === undefined ? undefined : cloneEntry(hit);
}

/** Case-insensitive substring search over uniqueFeatures + apiGroups text. */
export function executorsWithCapability(capabilitySubstring: string): ExecutorCompatEntry[] {
  if (typeof capabilitySubstring !== "string") return [];
  const needle = capabilitySubstring.trim().toLowerCase();
  if (needle.length === 0) return [];
  return EXECUTOR_COMPAT_DATA
    .filter((e) => [...e.uniqueFeatures, ...e.apiGroups].some((s) => s.toLowerCase().includes(needle)))
    .map(cloneEntry);
}

/** Total count + counts by status (keys sorted alphabetically). */
export function compatSummary(): CompatSummary {
  const counts = new Map<string, number>();
  for (const e of EXECUTOR_COMPAT_DATA) {
    const k = e.status !== undefined && e.status.length > 0 ? e.status : "unknown-status";
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const byStatus: Record<string, number> = {};
  for (const k of [...counts.keys()].sort()) byStatus[k] = counts.get(k) ?? 0;
  return { total: EXECUTOR_COMPAT_DATA.length, byStatus };
}
