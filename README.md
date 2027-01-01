<div align="center">

# nscc — Never Stop Claude Code

**Rate limit tidak boleh menghentikan coding Anda.**
A local proxy and web console for [Claude Code](https://docs.claude.com/en/docs/claude-code) that rotates between your Claude accounts and fails over to 9Router, OpenRouter, DeepSeek or any OpenAI-compatible endpoint — **mid-session, without losing context.**

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18-3c873a.svg)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/CLI-macOS%20%C2%B7%20Linux%20%C2%B7%20Windows-lightgrey.svg)](#-platform-support)

[Quick start](#-quick-start) · [Web UI](#-web-ui--manage-every-session-from-your-phone) · [Accounts](#-multiple-claude-accounts) · [Command reference](#-command-reference) · [Troubleshooting](#-troubleshooting)

</div>

> **⚠️ Unofficial community project.** nscc is not affiliated with, endorsed by, or supported by Anthropic. It runs a local proxy in front of the official `claude` CLI. Use it at your own discretion and make sure your usage complies with the Terms of Service of every account and provider you connect.

---

## Why nscc?

A 5-hour or weekly limit hits in the middle of a task, and the session stops. nscc sits between Claude Code and the API so that does not happen:

| Without nscc | With nscc |
| :--- | :--- |
| `429` ends the task and you wait hours | The proxy retries the **same request** on your next account, or on a fallback model |
| One account, one limit | Several accounts rotate automatically; disabled ones are never touched |
| Sessions live and die with a terminal | Sessions live in `tmux` and are managed from a browser or your phone |
| No idea how close you are to the limit | Per-account 5-hour / weekly usage, reset times and live countdowns |

---

## ✨ Features

**Never stop**
- 🔄 **Mid-session account rotation** — on `429`, `529`, `401` or `403` the same request is retried on the next Claude account. No restart, no lost context.
- 🛟 **Automatic fallback** — when every account is cooling down, requests go to 9Router, OpenRouter, DeepSeek or a custom OpenAI-compatible endpoint. Anthropic ⇄ OpenAI translation covers system prompts, parallel `tool_use` / `tool_result`, streaming SSE and thinking blocks.
- ⚡ **Force fallback** — `nscc -f` (whole session) or `/proxy-force on` (one running session, reversible) routes straight to the fallback provider.
- ⛔ **Disable an account** — switch an account off so it is never chosen, even during rotation. With every account off, nothing is sent to Anthropic at all.
- 🧠 **Native thinking blocks** — reasoning from fallback models streams as collapsible Claude Code `thinking` blocks; old ones are stripped from later turns to keep context small.
- 🧩 **Request hygiene** — mid-conversation `system` messages are folded into user turns, and structural `400` errors are relayed instead of being sent to the fallback.

**Web console** (`nscc web`)
- 📱 **Phone-first** — install it as a PWA; swipe the session panel open from the left or right edge.
- 💬 **Chat and terminal** per session, with Markdown tables, local slash commands, collapsible `/compact` summaries, attachments, and **Copy** buttons on code blocks, draft messages and whole replies.
- ⚠️ **"Needs your answer" cards** — trust-folder, MCP and permission dialogs are read from the terminal and answered with big buttons, from the home screen or the chat.
- 📊 **Usage at a glance** — context size per session, 5-hour and weekly limits per account, reset clock times and live countdowns.
- 🎨 **Six themes** (system, dark, AMOLED black, dusk, light, paper) plus text size, column width, sidebar width and density. Contrast is checked to WCAG AA.
- 🗂️ **Files** — file tree, Monaco editor, image / PDF / video / audio viewers; file paths in chat open in the preview dock.
- 🔒 **Safe remote access** — per-device revocable cookies, one-time QR pairing, rate-limited login, Cloudflare Tunnel, ngrok or Tailscale.

**In-chat commands** (installed as a native Claude Code plugin, zero LLM calls, never enter your context)
- `/proxy-account` · `/proxy-model` · `/proxy-force`

---

## 🏗️ How it works

```mermaid
flowchart LR
    CC["Claude Code CLI<br/>ANTHROPIC_BASE_URL = localhost:3456/s/SESSION"] --> P["nscc proxy :3456"]
    W["nscc web :3457<br/>browser / phone"] -. "tmux sessions" .-> CC
    P -->|"1 · active account"| A1["Anthropic<br/>account A"]
    P -->|"2 · on 429/401/403/529"| A2["Anthropic<br/>account B"]
    P -->|"3 · all unavailable<br/>or forced"| F["Fallback provider<br/>9Router · OpenRouter · DeepSeek · custom"]
    F -. "OpenAI ⇄ Anthropic<br/>translation" .-> P
```

1. `nscc` launches the `claude` CLI you already have and points `ANTHROPIC_BASE_URL` at a local proxy. Each session gets its own URL, so account and model choices are per session.
2. The proxy forwards to Anthropic with your active account. If Anthropic answers `429`, `529`, `401` or `403`, the account goes on cooldown — until the window that actually blocked it resets — and the **same request** is replayed on the next enabled account.
3. Only when no account is left does it translate the request to OpenAI format and send it to your fallback provider, translating the answer back.
4. Claude Code never sees the error, so the conversation continues.

Account tokens never leave your machine except in requests to Anthropic. The web console never sends tokens or API keys to the browser.

---

## ✅ Prerequisites

| Need | Why |
| :--- | :--- |
| **Node.js 18+** and npm | runs nscc |
| **[Claude Code](https://docs.claude.com/en/docs/claude-code)**, logged in | nscc wraps the official CLI; it does not replace it. `npm i -g @anthropic-ai/claude-code && claude login` |
| **`tmux`** — web console only | keeps sessions alive when the browser closes (`brew install tmux`) |
| A fallback provider — *optional* | an API key from [9Router](https://9router.com), [OpenRouter](https://openrouter.ai), [DeepSeek](https://platform.deepseek.com) or any OpenAI-compatible endpoint |

---

## 🚀 Quick start

### 1 · Install

```bash
git clone https://github.com/wildanlsfs/never-stop-claude-coding.git
cd never-stop-claude-coding
npm install
npm run build
npm link            # makes the `nscc` command global
nscc status         # verify
```

### 2 · Pick a fallback provider

<details open>
<summary><b>9Router</b> — cloud or local</summary>

```bash
# Cloud
nscc config -p 9router -u "https://9router.example.com/v1" -m "combo" -k "your-api-key"

# Local (http://localhost:20128/v1) — no API key needed
nscc config -p 9router
nscc models                          # list models and combos
nscc models --set "kr/claude-sonnet-4.5"
```
`http://localhost:20128` and `…/v1` both work; nscc appends `/v1` when needed.
</details>

<details>
<summary><b>OpenRouter</b></summary>

```bash
nscc config -p openrouter --api-key "sk-or-v1-…" --model "deepseek/deepseek-chat"
```
</details>

<details>
<summary><b>DeepSeek or any custom OpenAI-compatible endpoint</b></summary>

```bash
nscc config -p deepseek -k "your-deepseek-api-key"
# fully custom
nscc config -u "https://your-endpoint.example.com/v1" -k "your-api-key" -m "your-model-id"
```
</details>

### 3 · Launch

```bash
nscc            # your Claude account first; fallback only when needed
nscc -f         # force the fallback provider right now
nscc -c         # re-run `claude --print continue` after it exits (max 50)
nscc --print "explain this repo"    # any `claude` argument passes through
```

**Choosing the fallback model** (highest priority first):
`/proxy-model` in chat → `-m` flag → `NSCC_MODEL` env var → `.nscc.json` in the project (`{ "model": "…" }`) → global `~/.nscc/config.json`.

### 4 · Add more accounts *(optional, recommended)*

```bash
nscc account add work                       # runs `claude setup-token` for you
nscc account add personal --token "sk-ant-oat01-…"
nscc account list
```
Details in [Multiple Claude accounts](#-multiple-claude-accounts).

### 5 · Open the web console *(optional)*

```bash
nscc web --open              # standalone window; no token needed on this machine
nscc web-service install     # keep it running and start at login (macOS)
```
Details in [Web UI](#-web-ui--manage-every-session-from-your-phone).

---

## 👤 Multiple Claude accounts

Register as many Claude Pro/Max accounts or API keys as you have. When one is rate-limited, nscc puts it on cooldown and retries the **same request** on the next enabled account. Cooldowns are shared across sessions, so other sessions avoid a limited account too.

```bash
nscc account add <name> [--token <t>]   # add or update
nscc account list                       # cooldowns, default account, disabled accounts
nscc account use <name>                 # default for new sessions
nscc account disable <name>             # never use it (also skipped by rotation)
nscc account enable <name>
nscc account remove <name>
```

- **Cooldown follows the real reset time.** When Anthropic rejects a window (5-hour or weekly), the account returns exactly when that window resets — not after a fixed guess.
- **Disabled means disabled.** A disabled account is never the default, never a per-session choice and never a rotation target. If *every* account is disabled, requests skip Anthropic entirely and go to the fallback provider; if no fallback is configured you get a clear error instead of a silent call.
- **Per session.** `/proxy-account <number|name>` in chat switches only that session. `nscc account use` sets the default for new ones.

---

## 💬 In-chat commands

nscc installs a small native plugin at `~/.claude/skills/nscc/`. The commands run **locally** (`<local-command-stdout>`): no model call, no context pollution — like the built-in `/cost`.

| Command | What it does |
| :--- | :--- |
| `/proxy-account` | List accounts (active, cooldown, disabled) |
| `/proxy-account <n\|name>` | Switch **this session** to an account |
| `/proxy-model` | List models from your fallback provider |
| `/proxy-model <n\|id>` | Switch **this session's** fallback model |
| `/proxy-force on\|off\|status` | Send this session straight to the fallback provider, and back |

> After updating nscc while a session is open, run `/reload-plugins` once.

---

## 🌐 Web UI — manage every session from your phone

`nscc web` serves a local app (default <http://localhost:3457>) for many folders and sessions at once. Sessions run in `tmux`, so they survive closing the browser, and every one runs through nscc — rotation and fallback still apply.

```bash
nscc web --open                 # app window, no token on this machine
nscc web --qr                   # print a one-time QR code to pair a phone
nscc web-service install        # launchd agent: always on, starts at login (macOS)
nscc web-service status | uninstall
```

<table>
<tr><td width="50%">

**On a laptop**
- Sidebar with all sessions, status dots and search; collapses to an icon rail
- A centred reading column that adapts to wide screens
- Home screen sorted by attention: *waiting* → *working* → *ready*
- Split view with a file / preview dock

</td><td width="50%">

**On a phone**
- Install as an app (PWA); the session panel can sit on the **left or right** and opens with a **swipe**
- 44 px touch targets, quick-command row that appears only when you type `/`
- Notifications when Claude finishes or needs you *(while the page is open)*
- Safe-area and on-screen-keyboard aware

</td></tr>
</table>

**Settings → Tampilan** (stored per device): theme · text size · column width · sidebar width · density · panel side · swipe on/off.
**Settings → Akun & Model**: accounts with 5-hour / weekly bars, reset times, enable/disable, default account; fallback provider, API key and model picker.

Requirements: `tmux` and the `claude` CLI on `PATH`. On macOS, if sessions fail with `posix_spawnp failed`: `chmod +x node_modules/node-pty/prebuilds/*/spawn-helper`.

### Reaching it from a phone

The server listens on `127.0.0.1` only. Put one of these in front of it — **[full step-by-step guide →](docs/phone-access.md)**

| Route | Cost | Domain | Stable URL | Installable PWA | VPN app on phone |
| :--- | :--- | :---: | :---: | :---: | :---: |
| **Cloudflare Tunnel (named)** *(recommended)* | free + a domain | yes | yes | yes | no |
| Cloudflare quick tunnel | free | no | no | re-install each time | no |
| ngrok (free) | free | no | yes | no¹ | no |
| Tailscale | free | no | yes | yes | **yes** |

¹ ngrok's free interstitial page blocks Chrome's install check; the site itself works in a tab.

```bash
nscc web --tunnel cloudflare --tunnel-domain nscc.example.com --qr
nscc web-service install --tunnel cloudflare --tunnel-domain nscc.example.com
```

**Security.** Treat `~/.nscc/web.json` like a password — it controls your terminals and files.
Each device gets its own revocable cookie · QR codes are single-use and expire in 5 minutes · failed logins are rate-limited · the tokenless "this laptop" login works only for direct `localhost` requests, never through a proxy or tunnel · file access is limited to folders you added.

---

## 📚 Command reference

<details open>
<summary><b>Run</b></summary>

| Command | Description |
| :--- | :--- |
| `nscc [claude args]` | Launch Claude Code behind the proxy |
| `nscc -f`, `--fallback` | Force the fallback provider for this session |
| `nscc -m <model>`, `--model` | Fallback model for this session only |
| `nscc -c`, `--auto-continue` | After Claude Code exits, re-run it with `--print continue` (max 50, stops on error) |
| `nscc -v`, `--verbose` | Show proxy status |
| `nscc proxy --port <port>` | Run only the proxy (debugging, or as a service) |

</details>

<details>
<summary><b>Configure</b></summary>

| Command | Description |
| :--- | :--- |
| `nscc status` | Proxy, accounts and fallback overview (keys masked) |
| `nscc config -p <preset>` | Apply a preset: `9router`, `openrouter`, `deepseek` |
| `nscc config -k <key>` · `-u <url>` · `-m <model>` | API key, base URL, model |
| `nscc config -f true\|false` | Permanent force-fallback on/off |
| `nscc config --port <port>` | Proxy port (default `3456`) |
| `nscc config -v true\|false` | Persistent verbose logging |
| `nscc models` · `nscc models --set <id>` | List / choose the fallback model |

</details>

<details>
<summary><b>Accounts</b></summary>

| Command | Description |
| :--- | :--- |
| `nscc account add <name> [--token <t>]` | Add or update an account |
| `nscc account list` | Pool, cooldowns, disabled accounts |
| `nscc account use <name>` | Default account for new sessions |
| `nscc account disable <name>` · `enable <name>` | Switch an account off / on |
| `nscc account remove <name>` | Delete from the pool |

</details>

<details>
<summary><b>Web & logs</b></summary>

| Command | Description |
| :--- | :--- |
| `nscc web [--port] [--open] [--qr] [--url]` | Start the web console |
| `nscc web --tunnel cloudflare\|ngrok [--tunnel-domain] [--tunnel-name]` | Expose it publicly |
| `nscc web-service install\|uninstall\|status` | launchd agent (macOS) |
| `nscc logs` · `nscc logs -f` | Print / follow `~/.nscc/proxy.log` |

</details>

Files: configuration in `~/.nscc/config.json`, account tokens in `~/.nscc/accounts.json` (both `0600`), web state in `~/.nscc/web.json`, logs in `~/.nscc/proxy.log`.

---

## ⚠️ Choosing a fallback model

Reliable tool use depends on the model, not on nscc.

- Prefer full-size coding/agentic models documented as supporting OpenAI-style function calling. Free or "flash" tiers often answer in prose instead of issuing `tool_calls`, which stalls Claude Code. Catalogs change, so treat any model name as a starting point to test.
- 9Router's output compression ("caveman mode") rewrites tool calls as plain text. nscc sends `caveman: false` for local and cloud 9Router endpoints to keep tool schemas intact.
- Claude Code's own `tool_choice` is passed through (`auto` → `auto`, `any` → `required`, a named tool → that function), so the provider is asked to call tools whenever Claude Code asks it to.
- If a model still ends its turn with prose, nscc does **not** retry or fake a tool call. Switch to a stronger model (`nscc models --set <id>`), or use `nscc -c` as a blunt workaround (see below).
- `nscc -c` (`--auto-continue`) re-runs `claude --print continue` after Claude Code exits, up to 50 times, stopping on the first error. It restarts non-interactively, so it is for unattended runs, not a way to nudge a live session.

---

## 🖥️ Platform support

The CLI and proxy run wherever Node 18+ and the `claude` CLI run (macOS, Linux, Windows). The web console additionally needs `tmux` (macOS / Linux). Desktop notifications from the proxy use `osascript` and appear on macOS only; elsewhere watch `nscc logs -f`. `web-service` uses launchd and is macOS-only.

---

## 🔒 Security

- Treat `~/.nscc/config.json` and `~/.nscc/accounts.json` as credentials. Never commit or paste them.
- `nscc status` and `nscc account list` mask secrets — use them instead of `cat` when asking for help.
- If a key or token leaks, rotate it and update with `nscc config -k <new>` or `nscc account add <name> --token <new>`.
- Notification text is generic ("Claude is waiting") so conversation content never reaches a lock screen.

---

## 🩺 Troubleshooting

| Symptom | What to try |
| :--- | :--- |
| `nscc: command not found` | Run `npm link` again; check that `npm config get prefix`/bin is on `PATH` |
| Nothing happens on launch | Is `claude` installed and logged in (`claude login`)? nscc cannot run without it |
| Port 3456 in use | nscc frees a stale process automatically; otherwise `nscc config --port <n>` |
| Agent loop stalls on the fallback | The fallback model is answering in prose instead of calling tools. Follow it with `nscc logs -f`, then pick a stronger model: `nscc models --set <id>` |
| Session switched to the fallback while an account was free | Check the log for `⛔ … NOT falling back` (structural `400`) and `nscc account list` for disabled accounts |
| `HTTP 499` from the fallback on very long sessions | The provider timed out on a huge context — `/compact`, or `/proxy-force off` to return to Claude |
| Session ends right after starting in a new folder | Claude Code's trust dialog defaults to *No*. Answer it from the web console's dialog buttons |
| Sending from the web console fails | The toast states the reason (server restarting, login expired, session gone, message > 20 000 chars) and your text stays in the box |
| Phone does not update after an upgrade | Reload from **☰ → Muat ulang**; the app also checks for new versions every minute |
| Tunnel errors (`1033`, `502`) | The tunnel is down — `~/.nscc/web.log` and `nscc web-service status` |

Still stuck? Open an issue with `nscc status` output (keys are masked) and the relevant lines from `~/.nscc/proxy.log`.

---

## 🤝 Contributing

Issues and pull requests are welcome at [github.com/wildanlsfs/never-stop-claude-coding](https://github.com/wildanlsfs/never-stop-claude-coding).

```bash
npm install
npm test        # vitest — keep it green
npm run build   # tsc — must compile clean
```

<details>
<summary>Project layout</summary>

```
src/
├── cli/          command-line entry point and plugin installer
├── proxy/        local proxy, slash-command handling, request hygiene
├── translator/   Anthropic ⇄ OpenAI protocol translation
├── accounts/     account pool, cooldowns, limits, enable/disable
├── config/       settings schema and provider presets
├── web/          web console server, tmux sessions, files, search, pairing
│   └── public/   the PWA (vanilla JS + CSS)
└── utils/        logging, update notifier
tests/            vitest suites
docs/             extended guides
```

</details>

---

## 📄 License

[MIT](LICENSE)

## Suara ke teks (opsional)

Tombol 🎤 di mode chat mengubah suara jadi teks di Mac Anda sendiri. Butuh `ffmpeg` dan Rust (`cargo`), lalu:

```bash
sh scripts/install-tinyasr.sh
```

Ini memasang [TinyASR](https://github.com/dkaraush/tinyasr) (Indonesia dan Inggris). Untuk bahasa "Otomatis", atau bila TinyASR gagal, dipakai `whisper-cli` (whisper.cpp) dengan model ggml di `~/.cache/whisper-cpp-models/`.
