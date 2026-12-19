# Roblox-MCP for absolute beginners

Never used a terminal before? Never heard of Node.js or MCP? Perfect — this
page assumes **zero** experience and walks you from "nothing installed" to
your AI assistant happily exploring a Roblox game with you. It takes about
10 minutes. Follow the steps in order; don't skip ahead.

> Already know Git/Node/MCP? You want the [User Guide](GUIDE.md) instead.

## First: what even is this thing?

Roblox-MCP is a small translator that sits between two programs:

```
Your AI chat (Claude, Cursor, VS Code…)
        ↕  talks here
Roblox-MCP server (a tiny program you install)
        ↕  talks here (only on your own PC)
A small script ("the loader") inside your Roblox executor
        ↕
Roblox game
```

So instead of you copy-pasting code into your executor by hand, you can
simply **ask your AI in plain English** — *"show me what's in this game"*,
*"find every script that uses this remote"* — and it does the work through
Roblox-MCP's 139 tools.

### Words you'll see (in plain English)

| Word | What it actually means |
| --- | --- |
| **Executor** | The program you already use to run scripts in Roblox. You know this one. |
| **Loader** | One script file (`loader.lua`) that Roblox-MCP gives you. You paste it into your executor once per game session. That's the whole job. |
| **MCP server** | Roblox-MCP itself — a small program that runs on your PC and gives your AI its tools. |
| **MCP client** | Your AI chat program (Claude, Cursor, VS Code…). |
| **Bridge** | The connection between the server and the loader. It only exists on your own computer (`127.0.0.1` means "this PC, nowhere else"). |
| **Scan** | The first thing you always ask for: Roblox-MCP asks your executor "what can you actually do?" and remembers the answer. Tools only unlock after this. |
| **Terminal** | The black/white text window where you type commands. On Windows it's called **PowerShell** (search for it in the Start menu). |

## What you need (checklist)

- [ ] A Windows PC (the beginner path below is written for Windows)
- [ ] A Roblox executor you trust, already installed
- [ ] An AI chat program that supports MCP — for example Claude Desktop,
      Cursor, or VS Code with an AI assistant. (Any program that lets you
      add "MCP servers" in its settings works.)
- [ ] About 10 minutes

Nothing else. No programming knowledge needed.

## Fastest way — let your AI set it up for you

Don't want a 10-minute manual walkthrough? Copy the prompt below and paste
it to your AI assistant (any AI that can run commands on your PC). It will
install everything, edit your MCP config, and verify the connection —
you only need to click through the Node installer if asked, **close and
re-open your AI app when it tells you** (MCP servers only load at app
startup), and paste the loader into your executor when prompted. When it
finishes, it will tell you Roblox-MCP is live and give you prompts to try.

```
You are setting up Roblox-MCP for me on this Windows PC. Do the work yourself
step by step instead of only explaining — ask me only if a choice is ambiguous
or a dialog needs my click.

1) PREREQUISITES — Run `node -v`. If Node is missing or older than v20,
download the LTS installer from https://nodejs.org/en/download and install
it with the defaults (tell me if a UAC/admin dialog needs my click), then
re-check `node -v`.

2) GET ROBLOX-MCP — Download the newest `roblox-mcp-vX.Y.Z.zip` from
https://github.com/Code-Leafy/Roblox-MCP/releases and unzip it to a clear
folder (e.g. `%USERPROFILE%\Roblox-MCP`); or `git clone` the repo there if
git is available. In that folder run `npm install` (plus `npm run build`
only if you cloned). Verify `dist\server.js` exists.

3) CONNECT MY AI CLIENT — Work out which MCP client I use (Claude Desktop/
Code, Cursor, VS Code…). Find its MCP config, back it up (timestamped copy
next to it), and merge ONLY this entry (keep my other servers; use the real
absolute path from step 2):
{
  "mcpServers": {
    "roblox": {
      "command": "node",
      "args": ["<ROBLOX-MCP FOLDER>\\dist\\server.js"],
      "env": { "ROBLOX_MCP_PORT": "8787" }
    }
  }
}
Some clients use an `mcp` key instead of `mcpServers` — same fields.

4) RESTART MY CLIENT SO MCP LOADS — MCP servers only start when the client
app launches. Tell me to fully CLOSE and RE-OPEN my AI client app now
(and reopen this chat if needed), then wait for me to confirm I'm back.
If it supports reloading MCP servers/sessions without a restart, use that
instead. After restart, check that the `roblox` tools (e.g.
`executor_status`) are available. If they're missing, re-check the config
path and JSON validity, then have me restart the client once more.

5) LOAD THE LOADER IN-GAME — Tell me to join a game, open my executor, and
paste+Execute everything from http://127.0.0.1:8787/loader.lua (once per
game session). Wait until I confirm I executed it.

6) VERIFY IT'S LIVE — In order: call `executor_status` (a client must be
connected), then `executor_capabilities` (a present/missing scan matrix),
then optionally `executor_selftest`. If anything fails, fix it using the
troubleshooting table in `docs/TUTORIAL.md` inside the Roblox-MCP folder
(usual culprits: wrong config path, client not restarted, loader not
pasted/executed, executor without request/http_request/syn.request, port
mismatch between server and loader).

7) FINISH — Once the scan succeeds, tell me plainly: "✅ Roblox-MCP is live
and ready to use." Then summarize where you installed it, which client you
connected, and what my executor can do (decompile? remotes? screenshots?)
from the scan — and give me 3 example prompts to try. Remind me: paste the
loader once per game session, and if I ever change the MCP config I must
close/re-open the client app for it to take effect. Don't run destructive
in-game actions without asking me first.
```

Rather do it yourself? Continue with Step 1 below — same result, ten
minutes, fully in your hands.

## Step 1 — Install Node.js (the engine everything runs on)

1. Go to <https://nodejs.org/en/download> and download the **LTS** version
   for Windows.
2. Run the installer and click **Next** through everything (defaults are
   fine).
3. To check it worked: open the Start menu, type **PowerShell**, press
   Enter. In the window that opens, type this and press Enter:

   ```
   node -v
   ```

   You should see something like `v22.x.x`. If you see that, you're done
   with this step. (If Windows says "not recognized", close and reopen
   PowerShell, or re-run the installer.)

## Step 2 — Get Roblox-MCP (no Git needed)

The easiest way — download the ready-made release:

1. Go to the [Releases page](https://github.com/Code-Leafy/Roblox-MCP/releases).
2. Download the zip file attached to the newest release
   (`roblox-mcp-vX.Y.Z.zip`).
3. **Unzip it** somewhere you'll find it again, like your Desktop or
   `Documents`. Right-click → *Extract All* is fine.
4. Inside the unzipped folder you'll see `dist`, `roblox`, `package.json`,
   `mcp.example.json`, this tutorial, and a few other files. Leave them
   exactly where they are.

> Prefer code? Developers can instead `git clone` the repo and run
> `npm install && npm run build` — then continue at Step 3 identical.

Now tell the folder's contents to install their dependencies (one time):

5. Open a PowerShell window **inside the unzipped folder**: in File
   Explorer, click the address bar, type `powershell`, press Enter — a
   terminal opens in exactly the right place.
6. Type this and press Enter:

   ```
   npm install
   ```

   It may take a minute and print some warnings. When the blinking cursor
   returns, you're done. (The release zip already contains the built
   program, so there's nothing to compile.)

## Step 3 — Tell your AI chat where Roblox-MCP lives

Your AI needs one short config entry telling it: *"to use Roblox-MCP, run
the program at this path."* Roblox-MCP ships an example you can copy:

1. Open **`mcp.example.json`** from the folder you unzipped (any text
   editor). It looks like this:

   ```json
   {
     "mcpServers": {
       "roblox": {
         "command": "node",
         "args": ["C:\\path\\to\\Roblox-MCP\\dist\\server.js"],
         "env": { "ROBLOX_MCP_PORT": "8787" }
       }
     }
   }
   ```

2. Replace `C:\\path\\to\\Roblox-MCP` with the **real path of your unzipped
   folder** (for example `C:\\Users\\YourName\\Desktop\\roblox-mcp-vX.Y.Z`).
   Keep the double backslashes — the example already has them right.
3. Paste this block into your AI program's MCP settings:
   - **Claude Desktop:** Settings → Developer → *Edit Config*, paste it in,
     save.
   - **Cursor:** Settings → MCP → *Add new MCP server*, paste it in.
   - **VS Code:** open the Command Palette → *MCP: Add Server* → paste it
     (VS Code stores this in `.vscode/mcp.json`; the `mcpServers` block
     works as-is).
   - **Some other client:** find "MCP servers" in its settings and add the
     same block. A few clients nest it under an `mcp` key instead of
     `mcpServers` — the inner fields are identical.
4. **Restart your AI program.** It quietly starts Roblox-MCP for you in the
   background. (You'll never see a window — that's normal.)

## Step 4 — Paste the loader into your executor (once per session)

**Fastest way:** open your executor, paste this one line, press **Execute** —
it fetches the real loader from the program running on your PC:

```
loadstring(game:HttpGet("https://raw.githubusercontent.com/Code-Leafy/Roblox-MCP/main/roblox/bootstrapper.lua"))()
```

Then skip to "Say the magic words" below. Prefer doing it by hand? Same result:

1. Open your Roblox executor and join any game you like.
2. In your web browser, go to:

   ```
   http://127.0.0.1:8787/loader.lua
   ```

   ("`127.0.0.1` / localhost" just means *your own PC* — this page is
   served by the program you started in Step 3. If it doesn't load, your
   AI program probably isn't running yet: restart it and try again.)
3. Select **all** of the text on that page (Ctrl+A), copy it (Ctrl+C).
4. Paste it into your executor's script box (Ctrl+V) and press
   **Execute**.
5. That's it. The loader now sits quietly in the game, waiting for jobs.

Do this **once per Roblox session**. Join a new game? Paste + Execute
again. (Re-pasting is always safe — the new copy automatically replaces
the old one.)

## Step 5 — Say the magic words to your AI

Open the chat in your AI program and type exactly this, pressing Enter:

```
Call executor_status, then executor_capabilities. Tell me: is a client connected, and what can my executor do?
```

What should happen: your AI calls the two tools, and answers that a client
is connected and lists what your executor supports (decompile, remotes,
screenshots…). **This step matters** — tools stay locked until the scan in
`executor_capabilities` has run. If your AI starts trying things without
scanning first, just remind it: *"Scan first with executor_capabilities."*

## Step 6 — Try it for real

Copy-paste any of these into your AI chat:

```
Give me a brief overview of this game: its services, remotes, and anything that looks unused.
```

```
List the RemoteEvents in this game.
```

```
Search every script in this game for the word "Shop" in its source, and tell me which scripts use it.
```

```
Take a screenshot of the game.
```

When you're done exploring, you can simply close Roblox and your AI
program. To stop Roblox-MCP early on Windows, run `STOP.bat` in the
folder — or just close the AI program; it takes its background server
with it.

## Troubleshooting (plain-English fixes)

| What you see | What it means + what to do |
| --- | --- |
| The `loader.lua` browser page won't load | The server isn't running. Restart your AI program (Step 3), wait a few seconds, try again. |
| `node` is not recognized | Node.js isn't installed or PowerShell needs reopening. Redo Step 1, then reopen the terminal. |
| AI says "no capability scan cached yet" | The loader isn't in the game yet, or hasn't scanned. Paste + Execute the loader (Step 4), then ask for `executor_capabilities` again. |
| A tool the AI wants isn't available | Your executor genuinely doesn't offer that feature — that's Roblox-MCP protecting you from errors. Ask the AI: *"Call executor_tools_status and tell me why it's hidden."* |
| AI can't find the server / tools list is empty | The path in your config is probably wrong. Double-check it points at the `dist\server.js` inside **your unzipped folder**, then restart the AI program. |
| Jobs hang or time out | Your executor may not allow the loader to talk to your PC. Check the executor actually exposes an HTTP function (`request` / `http_request` / `syn.request`) — the scan output from `executor_capabilities` tells you. |
| "401" or token errors | Only if you turned on the optional token (see Security in the [User Guide](GUIDE.md)). Make sure the token in the config matches the one in `loader.lua`, or remove both. |

Still stuck? Open a
[GitHub issue](https://github.com/Code-Leafy/Roblox-MCP/issues) and say:
your AI program, your executor's name (from `executor_capabilities`), and
the exact error message. **Never paste tokens or passwords into an issue.**

## Is this safe?

Honest answer, calmly:

- Roblox-MCP **only runs on your own PC**. Nothing is sent to the internet
  by the bridge, and it works locally with no account.
- Its whole job is running your instructions in your game — so treat it
  like your executor itself: use executors you trust, and be careful with
  instructions that delete things. Read the short
  [Security policy](https://github.com/Code-Leafy/Roblox-MCP/blob/main/SECURITY.md)
  before using it on a shared computer; it explains the optional password
  ("token") you can turn on.

## Where to go next

- **[User Guide](GUIDE.md)** — tokens, ports, everyday workflows, updating.
- **[Full tool reference](reference.md)** — all 139 tools explained.
- **[README](../README.md)** — the full feature tour.

Welcome aboard — go ask your AI something about your game. 🎮
