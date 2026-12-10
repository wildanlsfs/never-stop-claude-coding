# Never Stop Claude Code (`nscc`) 🚀

> Never let a 5-hour rate limit break your coding flow. Fall back to 9Router, OpenRouter, or DeepSeek seamlessly without losing session context.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18.0.0-green.svg)](https://nodejs.org/)

> **⚠️ Unofficial community project.** `nscc` is not affiliated with, endorsed by, or supported by Anthropic. It works by running a local proxy in front of the official `claude` CLI — use it at your own discretion, and make sure your usage complies with the Terms of Service of every account/provider you connect through it.

---

## ✨ Features & Terminal UX Best Practices

- 🎯 **Direct Fallback Flag (`nscc -f`)**: Force 9Router / OpenRouter / DeepSeek routing **immediately**, even if your Claude rate limit has not been reached yet!
- 🔄 **Seamless Mid-Session Account Auto-Switch**: Register multiple Claude tokens (`nscc account add <name>`) and `nscc` automatically rotates on `429` / `529` / `401` / `403` **without exiting your session**, falling back to 9Router/OpenRouter only if all accounts are on cooldown.
- ⚡ **Native Local Slash Commands (`/proxy-model`, `/proxy-account`)**: Auto-installs a native Claude Code plugin (`~/.claude/skills/nscc/`) so `/proxy-model` and `/proxy-account` run as true local commands (`<local-command-stdout>`) — zero LLM calls and **zero chat context pollution**.
- 🧠 **Native Collapsible `thinking` Blocks**: Streams reasoning tokens (`reasoning_content` / `thinking`) from fallback providers as native Claude Code `thinking` blocks (`thinking_delta`) and strips historical thinking blocks on subsequent turns to keep context clean.
- 🔇 **100% Clean Terminal Output**: Runs proxy requests silently in the background so Claude Code's interactive TUI screen is **never corrupted** by log text or flickering.
- 🔔 **Native macOS Notifications**: Receive toast banners when `nscc` hot-swaps accounts or fails over to 9Router/OpenRouter (macOS only — see [Platform Support](#-platform-support)).
- 📜 **Live Proxy Logging (`nscc logs`)**: Log traffic to `~/.nscc/proxy.log`. Tail live logs in a separate split terminal using `nscc logs -f`.
- 🔀 **Transparent API Proxy**: Translates Anthropic's `/v1/messages` format (including system prompts, parallel tool execution turns `tool_use`/`tool_result`, thinking blocks, and streaming SSE events) into OpenAI `/v1/chat/completions` format, and back.
- 🌐 **First-Class 9Router Support**: Native presets for **9Router** (local `http://localhost:20128/v1` or cloud instance), **OpenRouter**, **DeepSeek**, and custom OpenAI-compatible endpoints.
- 🛡️ **Zero Context Loss**: Intercepts rate limits at the local proxy level before Claude Code sees the error, preserving your full prompt history and conversation state.

---

## 🏗️ Architecture

```
                       ┌──────────────────────────────────────────────┐
                       │              Claude Code CLI                 │
                       │    (ANTHROPIC_BASE_URL=http://localhost:3456)│
                       └──────────────────────┬───────────────────────┘
                                              │
                                     [ Active Session ]
                                              │
                       ┌──────────────────────▼───────────────────────┐
                       │          nscc Local Proxy Server             │
                       │               (Port 3456)                    │
                       └──────┬──────────────────────────────▲────────┘
                              │                              │ 429 Rate Limit
                     Fallback │                              │ (Intercepted)
                              ▼                              │
                       ┌─────────────────────────────────────┴────────┐
                       │  Anthropic <-> OpenAI Protocol Translator    │
                       │  (9Router / OpenRouter / DeepSeek / Custom)  │
                       └──────────────────────────────────────────────┘
```

`nscc` never talks to Anthropic on your behalf with new credentials — it launches the `claude` CLI you already have installed and authenticated, and simply points its `ANTHROPIC_BASE_URL` at a local proxy. That proxy tries your real Anthropic account first, and only reaches out to a fallback provider (9Router / OpenRouter / DeepSeek / any OpenAI-compatible endpoint) when your account is rate-limited or you explicitly force it to.

---

## ✅ Prerequisites

Before installing `nscc`, make sure you have:

1. **[Node.js](https://nodejs.org/) v18 or newer** (`node -v` to check) and npm.
2. **[Claude Code](https://docs.claude.com/en/docs/claude-code) installed and logged in.** `nscc` wraps the official `claude` CLI — it does not replace it.
   ```bash
   npm install -g @anthropic-ai/claude-code
   claude login
   ```
3. **(Optional) A fallback provider account** if you want automatic failover when you hit a rate limit — an API key from [9Router](https://9router.com), [OpenRouter](https://openrouter.ai), [DeepSeek](https://platform.deepseek.com), or any other OpenAI-compatible endpoint.

---

## 🚀 Quick Start

### 1. Install `nscc`

Clone the repository and install dependencies:
```bash
git clone https://github.com/wildanlsfs/never-stop-claude-coding.git
cd never-stop-claude-coding
npm install
npm run build
npm link
```

`npm link` makes the `nscc` command available globally. Verify it worked:
```bash
nscc status
```

---

### 2. Configure a Fallback Provider

You need at least one fallback provider configured so `nscc` has somewhere to go when your Claude account hits a rate limit (or when you use `-f` to force it).

#### Option A: 9Router (Cloud or Local)
For 9Router Cloud:
```bash
nscc config -p 9router -u "https://9router.example.com/v1" -m "combo" -k "your-9router-api-key"
```

For 9Router Local (`http://localhost:20128/v1`, e.g. running 9Router yourself):
```bash
nscc config -p 9router
# and pick a model or combo from your 9Router instance:
nscc models
nscc models --set "kr/claude-sonnet-4.5"
```
> **Tip:** Both `http://localhost:20128` and `http://localhost:20128/v1` work (`nscc` appends `/v1` automatically when needed), and local `localhost`/`127.0.0.1` 9Router instances work without requiring an API key.

#### Option B: OpenRouter
```bash
nscc config -p openrouter --api-key "sk-or-v1-your-openrouter-key" --model "deepseek/deepseek-chat"
```

#### Option C: DeepSeek or any custom OpenAI-compatible endpoint
```bash
nscc config -p deepseek -k "your-deepseek-api-key"
# or fully custom:
nscc config -u "https://your-endpoint.example.com/v1" -k "your-api-key" -m "your-model-id"
```

Not sure which model ID to use? List what your provider currently offers:
```bash
nscc models
```

---

### 3. Launch a Never-Stopping Claude Code Session

#### Normal Auto Mode (uses your Claude account first, auto-switches to the fallback provider only on a rate limit):
```bash
nscc
```

#### Force Fallback Mode (routes directly to your fallback provider immediately, skipping Anthropic):
```bash
nscc -f
```

Any arguments you'd normally pass to `claude` can be passed through `nscc` directly, e.g. `nscc --print "explain this repo"`.

#### Per-Session / Per-Project Model Override:
Need a different fallback model for each project or terminal session without changing your global config?
```bash
# Override for this session only:
nscc -m "kr/claude-sonnet-4.5"
nscc -f -m "deepseek/deepseek-chat"

# Or via environment variable:
NSCC_MODEL="combo" nscc -f

# Or create a .nscc.json file in your project root:
# { "model": "kr/claude-sonnet-4.5" }
```
Priority order: `/proxy-model` in-chat override > `-m / --model` flag > `NSCC_MODEL` env var > `.nscc.json` in current directory > global `~/.nscc/config.json`.

You can also switch models **mid-chat** inside Claude Code (for the current session only) using native local slash commands:
- `/proxy-model` — list available models from your configured provider (e.g. 9Router)
- `/proxy-model <number>` or `/proxy-model <model_id>` — switch the active session's model immediately

---

### 4. Multi-Account Auto-Rotation (`nscc account`)

If you have multiple Claude Pro/Max accounts or API keys, you can register them in `nscc`'s account pool. When the active account hits a rate limit (`429` / `529`) or auth error (`401` / `403`), `nscc` automatically marks it on cooldown (`Retry-After`) and retries the exact same request with your next available Claude account **mid-session without exiting Claude Code**. Only when all registered Claude accounts are on cooldown does `nscc` fail over to your configured fallback provider (9Router / OpenRouter / DeepSeek).

```bash
# Add a Claude account (launches `claude setup-token` interactively, or pass --token directly):
nscc account add work
nscc account add personal --token "sk-ant-oat01-..."

# Check account pool and cooldown status:
nscc account list

# Manually switch the active account from terminal:
nscc account use personal

# Remove an account:
nscc account remove work
```

Inside a running Claude Code session, you can also inspect or switch accounts at any time without leaving the TUI:
- `/proxy-account` — opens Claude Code's native picker listing registered accounts (active marked, cooldown shown)
- `/proxy-account <number>` or `/proxy-account <name>` — switch directly
- **Per-session**: the choice applies to **this session only**; other sessions keep their own account. Rate-limit rotation is also per session (cooldowns are shared, so other sessions avoid a limited account). `nscc account use <name>` sets the default for new sessions.

---

### 5. Native Local Slash Commands & Collapsible Thinking

`nscc` automatically installs a lightweight native Claude Code plugin at `~/.claude/skills/nscc/` (`nscc@skills-dir`).
- **`/proxy-model` and `/proxy-account` run locally (`type: "local"`)**: Output is rendered directly in `<local-command-stdout>` (just like built-in `/status` or `/cost`). They never call `/v1/messages` and **never enter your conversation history or LLM token context**.
- **Native `thinking` blocks**: Reasoning output (`reasoning_content` / `thinking`) from fallback providers is translated into native Anthropic `thinking` blocks (`thinking_delta`), and historical thinking blocks are automatically stripped from subsequent turns so they do not bloat your context window.
- **Upgrading while a session is open**: If you update `nscc` while a Claude Code session is already running, type `/reload-plugins` once inside Claude Code to activate the updated local commands.

---

## ⚙️ Configuration Commands

| Command | Description |
| :--- | :--- |
| `nscc` | Launch Claude Code with silent background proxy (auto-switch on limit) |
| `nscc -f` / `nscc --fallback` | Force route directly to the fallback provider immediately for this session |
| `nscc -m <model>` / `nscc --model <model>` | Override the fallback model for this session only (or use `NSCC_MODEL` / `.nscc.json`) |
| `nscc -c` / `nscc --auto-continue` | Auto re-inject "continue" when Claude Code (or the fallback model) stops mid-task |
| `nscc config -f true` | Enable permanent direct fallback mode |
| `nscc config -f false` | Disable permanent direct fallback mode (return to auto-switch on 429) |
| `nscc config -p <preset>` | Apply a provider preset (`9router`, `openrouter`, `deepseek`) |
| `nscc config -k <key>` | Set fallback API key |
| `nscc config -u <url>` | Set custom fallback base URL (e.g. `https://9router.example.com/v1`) |
| `nscc config -m <model>` | Set target fallback model |
| `nscc config --port <port>` | Set the local proxy port (default `3456`) |
| `nscc config -v true` \| `false` | Persist verbose proxy logging on/off |
| `nscc status` | Display status of proxy port, account pool, and active fallback configuration |
| `nscc models` | Fetch & list all available models from the configured fallback provider |
| `nscc models --set <model_id>` | Set and save the active fallback model |
| `nscc account add <name>` | Add a Claude account token (via `claude setup-token` or `--token`) for mid-session auto-switch |
| `nscc account list` | List registered Claude accounts and cooldown status |
| `nscc account use <name>` | Set the default Claude account for new sessions |
| `nscc account remove <name>` | Remove a Claude account from the pool |
| `/proxy-model [num\|id]` | Native local in-chat command to list or switch the session's fallback model (zero context pollution) |
| `/proxy-account [num\|name]` | Native local in-chat command to list or switch Claude accounts mid-session (zero context pollution) |
| `nscc logs` | Print the proxy log file (`~/.nscc/proxy.log`) |
| `nscc logs -f` | Tail live proxy logs in real-time |
| `nscc proxy --port <port>` | Run the proxy server standalone in the foreground (mainly for debugging) |

All configuration is stored in `~/.nscc/config.json` and account tokens in `~/.nscc/accounts.json` (`0600` permissions). See [Security Note](#-security-note) below before sharing those files or your dotfiles.

---

## ⚠️ Known Limitations & Model Selection Guide

When using **Force Fallback Mode** (`nscc -f`) with 9Router, OpenRouter, or a custom endpoint, the reliability of autonomous tool execution depends heavily on the chosen fallback model.

### 1. Model Tool-Calling Adherence (Function Calling)
- **Rotator & free/flash-tier models** are often optimized for chat responses and may summarize tool output in plain text, returning `finish_reason: "stop"` instead of issuing structured `tool_calls` JSON. This can cause Claude Code to halt mid-task.
- **Output Compression / Caveman Mode**: 9Router features output compression ("Caveman mode"), which converts tool call JSON into plain text summaries. `nscc` automatically passes `caveman: false` for both local (`localhost:20128` / `9router` preset) and cloud 9Router endpoints to preserve tool call schemas.
- **Choosing a model**: prefer models explicitly documented as supporting OpenAI-style function calling / tool use. Run `nscc models` to see what your configured provider currently offers, and prefer full-size coding/agentic models over free or "flash" tiers when running multi-step tool loops — provider catalogs change often, so treat any specific model name as a starting point to test, not a guarantee.
- If a model keeps replying in plain text instead of calling tools, `nscc` will automatically retry once with `tool_choice: "required"` before giving up and injecting a keepalive no-op so your session doesn't hang — check `nscc logs -f` for `[auto-retry]` / `[synthetic-continue]` lines to see this happening live.

### 2. Auto-Continue Mode (`-c` / `--auto-continue`)
If a fallback model halts mid-task by returning a text summary instead of a tool call, `nscc -c` automatically re-injects task context to re-anchor the model into continuing the execution loop.

---

## 🌐 Web UI (`nscc web`): sessions, chat, files, phone access

`nscc web` starts a local web app (default `http://localhost:3457`) that manages many folders and Claude sessions in one place: live sessions (tmux-backed, they survive closing the browser), a chat view and a terminal view per session, history with full-text search, a file tree, code editor, image and PDF viewers, file/image attachments, and a settings page for accounts and fallback models. Every session runs through `nscc`, so account rotation and fallback still apply.

```bash
npm run build
nscc web --open          # opens the app in its own window; no token needed on this machine
nscc web-service install # optional: keep it running and start at login (macOS launchd)
```

Requirements: `tmux` and the `claude` CLI on PATH. On macOS, if sessions fail with `posix_spawnp failed`, run `chmod +x node_modules/node-pty/prebuilds/*/spawn-helper`.

### Using it from your phone (pick one route)

The server only listens on `127.0.0.1`. To reach it from another device you put a tunnel or VPN in front of it. Pairing is the same for every route: open **Hubungkan HP** in the sidebar and scan the one-time QR code (valid 5 minutes, single use), or open the printed link that ends in `#t=<token>`.

| Route | Cost | Domain needed | Stable URL | Installable as PWA | Phone needs VPN app | Best for |
|---|---|---|---|---|---|---|
| **Cloudflare Tunnel (named)** | free + your domain | yes | yes | yes | no | daily use, the cleanest setup |
| **Cloudflare quick tunnel** | free | no | no (changes on restart) | yes, but re-install after each change | no | trying it out |
| **ngrok (free)** | free | no (1 free static domain) | yes | **no** (see note) | no | quick access in a browser tab |
| **Tailscale** | free | no | yes | yes | **yes** | private access, nothing exposed to the internet |

> **ngrok free plan and the PWA:** ngrok shows an interstitial warning page to browsers on free plans. Chrome's install check fetches `manifest.webmanifest`, the icon and `sw.js` without your approval cookie, receives that HTML page instead, and reports "this app cannot be installed". The site itself works fine in a tab (tap **Visit Site** once). A paid ngrok plan removes the page.

#### A) Cloudflare Tunnel with your own domain (recommended)

You get a fixed address such as `https://nscc.example.com` that never changes, works as an installable app, and needs no VPN on the phone. Replace `example.com` below with your domain. Total time: about 15 minutes plus DNS propagation.

**Step 1: Create a free Cloudflare account** at https://dash.cloudflare.com/sign-up and verify your email.

**Step 2: Add your domain to Cloudflare**
1. In the dashboard click **Add a domain** (or open `dash.cloudflare.com` → **Domains** → **Onboard a domain**).
2. Enter your domain, e.g. `example.com`, and continue. Leave the AI/bot options at their defaults.
3. Choose the **Free** plan.
4. Cloudflare scans your existing DNS and shows a **Review your DNS records** page. Compare it with your current DNS provider's list (usually your registrar) and add anything missing, especially `A`, `AAAA`, `CNAME`, `MX` and `TXT` records. This matters if the domain already hosts a website or email.
5. For every record that belongs to an existing website or service, set **Proxy status** to **DNS only** (grey cloud) so nothing changes for it. Only turn proxying on if you know you want it. Firebase Hosting, for example, should stay DNS only.
6. Click **Continue to activation**. If a "not fully protected" warning appears, choose **I'll do this later**.
7. Cloudflare now shows two nameservers, such as `xxx.ns.cloudflare.com` and `yyy.ns.cloudflare.com`. Keep this page open or note them down.

**Step 3: Point the domain at Cloudflare (at your registrar)**
1. Log in where you bought the domain (Hostinger, Niagahoster, Namecheap, GoDaddy, and so on).
2. Open the domain's **DNS / Nameservers** page.
3. Choose **Change nameservers** (custom nameservers), replace the existing ones with the two from Cloudflare, and save. Remove the old nameservers; do not mix them.
4. Wait for propagation, from a few minutes up to 24 hours. Check progress with:
   ```bash
   dig +short NS example.com @1.1.1.1      # should list the two cloudflare.com names
   ```
   Cloudflare also sends an email, and the domain status changes from *Pending* to *Active*.
5. While waiting, confirm the existing website still opens. If something broke, a record is missing in step 2.4; add it in Cloudflare → **DNS** → **Records**.

> Moving nameservers moves *all* DNS for that domain to Cloudflare. If you do not want that for a domain that is in production, buy a cheap separate domain just for nscc and move only that one.

**Step 4: Install `cloudflared` and sign in** (once the domain is Active)
```bash
brew install cloudflared                 # other systems: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/
cloudflared tunnel login                 # opens a browser; choose your domain and click Authorize
```
This writes a certificate to `~/.cloudflared/cert.pem`.

**Step 5: Create the tunnel and its address**
```bash
cloudflared tunnel create nscc                          # creates the tunnel and a credentials file in ~/.cloudflared/
cloudflared tunnel route dns nscc nscc.example.com      # adds the DNS record nscc.example.com -> the tunnel
```
Pick any subdomain you like instead of `nscc`. Cloudflare adds the DNS record for you; you can check it in the dashboard under **DNS** → **Records**.

**Step 6: Run nscc through the tunnel**
```bash
npm run build
nscc web --tunnel cloudflare --tunnel-domain nscc.example.com --qr
```
It prints the public address, a one-time pairing QR code, and the token. If you named the tunnel something other than `nscc`, add `--tunnel-name <name>`.

**Step 7: Keep it running and start it at login (macOS)**
```bash
nscc web-service install --tunnel cloudflare --tunnel-domain nscc.example.com
nscc web-service status
```
If install reports `Bootstrap failed`, run the same command once more.

**Step 8: Connect your phone**
1. On the phone open `https://nscc.example.com` in Chrome (Android) or Safari (iPhone).
2. Scan the QR code from **Hubungkan HP** in the laptop app, or open the link ending in `#t=<token>`.
3. Install it: Chrome menu ⋮ → **Install app**, or Safari **Share** → **Add to Home Screen**.

**Troubleshooting**
- `1033` or `502` from Cloudflare: the tunnel is not running. Check `~/.nscc/web.log` and `nscc web-service status`.
- `cloudflared tunnel login` shows no domains: the domain is not Active in this Cloudflare account yet.
- The address does not resolve: the DNS record from step 5 is missing, or the domain is still Pending. Re-run the `route dns` command.
- The page loads but asks for a token on the laptop: expected, because tunnel traffic is treated as remote. Use `http://localhost:3457` on the laptop itself.

Optional extra layer: in the Cloudflare **Zero Trust** dashboard, add an **Access** policy (email one-time PIN) in front of the hostname so strangers cannot even reach the login screen.

#### B) Cloudflare quick tunnel (no account, no domain)

```bash
nscc web --tunnel cloudflare --qr
```
Prints a random `https://<words>.trycloudflare.com` URL. It changes every time the command restarts, so an installed PWA stops working after a restart. Good for a first test; Cloudflare gives no uptime guarantee for quick tunnels.

#### C) ngrok

```bash
brew install ngrok && ngrok config add-authtoken <your-token>   # token from dashboard.ngrok.com
ngrok update                                                    # old agents are rejected by ngrok
nscc web --tunnel ngrok --tunnel-domain <your-free-static-domain>.ngrok-free.dev --qr
nscc web-service install --tunnel ngrok --tunnel-domain <your-free-static-domain>.ngrok-free.dev
```
Without `--tunnel-domain` ngrok assigns a random URL. Your free static domain is listed at dashboard.ngrok.com → **Domains**. See the PWA note above.

#### D) Tailscale (private VPN, nothing public)

Install Tailscale on the computer and the phone and sign in to the same account, then:
```bash
tailscale serve --bg --https=8443 3457    # use --https=443 if that port is free
nscc web --qr                             # detects the tailscale serve address automatically
```
Enable **HTTPS certificates** once in the Tailscale admin console (DNS page). Do not use Funnel unless you want the app public. The phone must have the Tailscale VPN switched on to connect. Use `--url https://<machine>.<tailnet>.ts.net:8443` if the address is not detected.

### Security when exposed to the internet

- Treat the token in `~/.nscc/web.json` like a password: whoever holds it controls your terminals and files.
- Every device gets its own revocable cookie (**Hubungkan HP** → device list). QR codes are one-time and expire in 5 minutes.
- Login attempts are rate limited (8 failures per client address or 40 overall in 10 minutes, then HTTP 429).
- The no-token "this laptop" login only works for direct `localhost` requests; anything that arrived through a proxy or tunnel (`X-Forwarded-*`, `CF-Connecting-IP`, and similar headers) must authenticate.
- File access is restricted to the folders you added as workspaces.
- Sleeping laptops drop the connection; use `caffeinate -s` or adjust Energy settings if you need it always on.

---

## 🖥️ Platform Support

`nscc` itself is a Node.js CLI and runs anywhere Node 18+ and the `claude` CLI run (macOS, Linux, Windows).

- **Desktop notifications** (`Logger.notify`) use `osascript` and only fire on **macOS**. On other platforms `nscc` still works — you just won't get the toast banners; use `nscc logs -f` to watch events instead.

---

## 🔒 Security Note

`nscc` stores your fallback provider API key at `~/.nscc/config.json` and registered Claude account tokens at `~/.nscc/accounts.json` (written with `0600` owner-only permissions). Treat both files as credential files:

- Don't commit them, share them, or paste their contents when asking for help.
- `nscc status` and `nscc account list` mask your keys/tokens — prefer those commands over `cat`-ing the JSON files when troubleshooting in public.
- If a key or token ever leaks, revoke/rotate it immediately and update via `nscc config -k <new-key>` or `nscc account add <name> --token <new-token>`.

---

## 🩺 Troubleshooting

- **Tool calls / agent loop seem to stall or hang when using the fallback provider**: run `nscc logs -f` in a second terminal while reproducing the issue. Look for `[auto-retry]` or `[synthetic-continue]` — these indicate the fallback *model* isn't reliably returning tool calls (see [Model Selection Guide](#-known-limitations--model-selection-guide) above), which is usually fixed by switching to a stronger/full-size model via `nscc models --set <model_id>`.
- **`nscc: command not found`**: re-run `npm link` from the repo directory, or confirm your npm global bin directory is on your `PATH` (`npm config get prefix`).
- **Proxy port already in use**: `nscc` will attempt to free a stale process on its configured port automatically; if it still fails, change the port with `nscc config --port <new-port>`.
- **Nothing happens / immediate error on launch**: confirm the `claude` CLI is installed and you're logged in (`claude login`) — `nscc` launches `claude` as a subprocess and can't do anything if it isn't on your `PATH`.
- **Still stuck?** Open an issue with the output of `nscc status` (key redacted) and the relevant lines from `~/.nscc/proxy.log`.

---

## 🤝 Contributing

Issues and pull requests are welcome at [github.com/wildanlsfs/never-stop-claude-coding](https://github.com/wildanlsfs/never-stop-claude-coding). Before opening a PR:

```bash
npm install
npm test        # vitest — please keep this green
npm run build   # tsc — must compile clean
```

---

## 📄 License

Distributed under the MIT License. See `LICENSE` for more information.
