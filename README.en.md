# MewCode

[![CI](https://github.com/naxietian/Mewcode-ev-/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/naxietian/Mewcode-ev-/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/naxietian/Mewcode-ev-?display_name=tag&sort=semver)](https://github.com/naxietian/Mewcode-ev-/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Java 21+](https://img.shields.io/badge/Java-21%2B-orange.svg)](https://adoptium.net/)
[![Electron](https://img.shields.io/badge/Electron-38-47848F.svg)](https://www.electronjs.org/)
[![Platforms](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey.svg)](#installation)
[![GitHub stars](https://img.shields.io/github/stars/naxietian/Mewcode-ev-?style=social)](https://github.com/naxietian/Mewcode-ev-/stargazers)

> **MewCode** is a local-first AI coding assistant written from scratch in **Java 21**: one core, three shapes — a terminal **TUI**, a browser **Web** UI, and an **Electron desktop app**. It is not just a chat wrapper: file I/O, command execution, permission approval, subagents, MCP / Skills / Hooks, IM bots, and backup/restore are all first-class, controllable tools: sessions stay on your machine, API keys go to the system keychain, and no telemetry is collected by default.

[中文](README.md) · **English** · [Changelog](CHANGELOG.md) · [Security Guide](docs/security.md) · [Architecture](docs/architecture.md) · [TUI Manual](docs/tui.md) · [Release Process](docs/release-process.md)

---

## Screenshots

![MewCode desktop main UI: sidebar, conversation timeline, composer, and docked terminal](docs/03-frontend/screenshots/m23-release74-final.png)

*Desktop main UI: session sidebar on the left, conversation/tool timeline, docked PTY terminal at the bottom, and the composer (model, permission mode, usage at a glance).*

| Terminal dragged to 70% of the window height | Sidebar width dragged (200–480 px) |
| --- | --- |
| ![Terminal dragged to max height](docs/03-frontend/screenshots/m23-release74-terminal-max.png) | ![Sidebar drag and conversation](docs/03-frontend/screenshots/m23-release74-sidebar.png) |

| Plugin package manager (Settings → Plugins) | IM bots (Settings → Bots) |
| --- | --- |
| ![Plugins settings](docs/03-frontend/screenshots/m22-release73-plugins.png) | ![Bots settings](docs/03-frontend/screenshots/m22-release73-bots.png) |

| Sandbox & approval (Settings → Advanced; Windows shows Job Object capability boundaries) | Performance & observability (Settings → Diagnostics) |
| --- | --- |
| ![Sandbox and approval settings](docs/03-frontend/screenshots/m24-release76-sandbox.png) | ![Performance and observability panel](docs/03-frontend/screenshots/m24-release76-performance.png) |

| Backup & restore (Settings → Advanced) | Desktop main UI (terminal and sidebar) |
| --- | --- |
| ![Backup and restore settings](docs/03-frontend/screenshots/m24-release76-backup.png) | ![Desktop main UI](docs/03-frontend/screenshots/m23-release74-final.png) |

*More screenshots (including v0.4.0 security & quality hardening and v0.5.0 credentials/sandbox/observability) live in [`docs/03-frontend/screenshots/`](docs/03-frontend/screenshots/).*

---

## Table of Contents

- [Core Features](#core-features)
- [What's New in v0.5.0](#whats-new-in-v050)
- [Installation](#installation)
- [Quick Start](#quick-start)
- [Configuration](#configuration)
- [Command Line](#command-line)
- [Security & Privacy](#security--privacy)
- [Documentation Index](#documentation-index)
- [Architecture Overview](#architecture-overview)
- [Development Guide](#development-guide)
- [Release Process](#release-process)
- [Known Limitations](#known-limitations)
- [Contributing](#contributing)
- [License](#license)
- [Star History](#star-history)

---

## Core Features

**One core, three shapes**

- A single Java 21 backend serves the **TUI** (JLine raw mode + mordant Markdown rendering), the **Web UI** (React 19 + Vite + Mantine), and the **desktop app** (Electron 38 shell + bundled jlink-trimmed JRE + the same fat jar; install and run without a system Java).
- All shapes share sessions, memory, permissions, tools, skills, MCP, and configuration; the TUI, `-p` non-interactive mode, Web, and desktop behave consistently.
- Streaming output, persistent sessions (JSONL), reconnect, and history replay.

**Tool-driven, not a chat wrapper**

- Full tool set: file read/write/edit, Glob/Grep, Bash, TodoWrite, AskUserQuestion, ToolSearch, McpCall, EnterWorktree/ExitWorktree, ExitPlanMode, LoadSkill/InstallSkill, Agent, task/team collaboration tools, SyntheticOutput.
- Four permission tiers (view-only / edit in workspace / plan mode / full access) plus rule files, so every step stays controllable.
- Command sandbox on Linux (bubblewrap) and macOS (Seatbelt): timeouts, output caps, network switch, isolated temp dirs; **Windows (v0.5.0)** uses a Job Object for process-count / job-memory / CPU-time limits and parent-child cleanup, but **provides no filesystem or network isolation** — `auto_allow` does not take effect on Windows and commands still go through approval.
- Plan mode, Git worktree isolation, context compaction (searchable and restorable), file history and checkpoint rewind.
- **Large-repo tool performance (v0.5.0)**: a process-wide `WorkspaceIndex` cache with incremental mtime/size refresh, shared by Glob and Grep, so repeated calls no longer rescan the whole tree.

**An extensible agent system**

- Three toggles — subagents, coordinator mode, session fork — hot-switchable and persisted, with validation based on *effective* values.
- **Configurable subagent recursion depth**: `max_subagent_depth` 0–5, default 1, enforced both by the `Agent` tool and the execution path.
- Task lists, team collaboration (`--teammate` teammate processes), custom agents (`.mewcode/agents/*.md`).
- Skills (`SKILL.md`, install from GitHub / skills.sh, `mode: fork`), MCP client (stdio and Streamable HTTP), Hooks (command / message / HTTP), long-term memory with automatic recall.
- **Plugin packages** (v0.3.0): install from a local directory or zip, enable/disable, uninstall; one plugin can bundle skills, commands, agents, Hooks, and MCP servers (v0.4.0 adds explicit trust confirmation on install).
- **IM bots** (v0.3.0): generic webhook / Feishu / WeCom / OneBot channels; verify the inbound token or the platform's official signature, run an Agent turn, and post the reply back; the settings page shows masked status and lets you send a test message.
- **Chinese / English UI**: switch under Settings → General and it persists; covers the welcome page, composer, approval/ask cards, banners, status bar, and other core interaction surfaces.

**Model providers**

- 9 built-in provider presets (DeepSeek, OpenCode, Zhipu, LongCat, Jiyuan Ludong, Kimi, MiniMax, MiMo, Qwen) plus custom providers (`anthropic` / `openai` / `openai-compat`); dynamic model-list refresh by fetching `/models` with your Base URL / API key.
- Reasoning effort (default / Low / Medium / High): provider-level default plus a temporary per-composer model-menu override, hot-applied without interrupting the session.
- Context window inferred/probed automatically; `context_window` and `max_output_tokens` can be set explicitly; API keys can be saved in the **system credential store** (Windows DPAPI / macOS Keychain / Linux Secret Service, falling back to an AES-256-GCM encrypted file), or stored as environment-variable names only (`api_key_env`); `config.yaml` no longer receives plaintext keys by default.

**Desktop and Web experience**

- **Drag-resizable composer, sidebar, and terminal**: drag the composer's top edge for height (default 104 px, 56–520 px), the sidebar's right edge for width (default 272 px, 200–480 px), and the terminal's top edge for height (default 300 px, 140 px–70 vh). During a drag only the DOM is updated and preferences are written on release; keyboard ←/→/↑/↓/Home/End and double-click-to-reset are supported; the handles are hidden on mobile.
- **Session management**: rename / pin / archive / delete from the sidebar "…" menu; fork a session (keeps the prefix conversation, todos, and file history); edit and regenerate messages; checkpoint rewind and undo; `@` to reference workspace files and search files.
- **Attachments**: images and arbitrary file attachments (500 MiB / 200 MiB quotas, configurable); file viewer with preview and editing (`baseHash` conflict protection).
- **Guide while running**: inject a plain-text message into the current task while it runs, applied at the next step boundary; the normal queue waits for the current turn to finish.
- **Terminal panel**: built-in PTY (ConPTY / Unix pty), drag-resizable, multi-tab, side-by-side with the conversation.
- **Command palette**: `⌘K` / `Ctrl+K` for a global command palette (new/switch session, settings, theme, etc.).
- **Reading and efficiency**: virtual scrolling for long sessions (v0.5.0 incremental layout and row-height caching for steadier scrolling), turn outline and step jumps, compact tool cards with automatic collapsing of consecutive calls, thinking blocks, Markdown tables / collapsible code blocks with copy, font scaling, theme switching.
- **Settings center**: model providers, agent toggles, MCP, Hooks, sandbox/approval, attachment quotas, network proxy, backup & restore, plugins, bots, diagnostics (including the "Performance & Observability" panel), logs, shortcuts, storage/paths, and about.
- **Credentials & keychain (v0.5.0)**: when you enter an API key under Model Providers, saving writes it to the system credential store from the frontend/desktop as appropriate; the settings page shows a "stored in credential store" state and can remove the saved key with one click; if the credential write fails during a desktop save, the save is aborted with an error instead of writing the plaintext key to `config.yaml`.
- **Backup & restore**: export/import workspace data and configuration (`?includeConfig=false` excludes `config.yaml` from a full backup; `?settingsOnly=true` exports configuration only), manifest verification, and path-traversal protection; v0.4.0 adds password-encrypted export (`.mewbackup`) and encrypted import, with an automatic snapshot before import (encrypted too when a password is set).
- **App-level HTTP proxy**: model requests, MCP HTTP, Hooks HTTP, skill installs, and other backend HTTP calls share one proxy; falls back to environment variables when unset.
- **Auto-update (desktop)**: delayed check after launch, banner/settings prompt, manual confirmation to download and "Restart & install".

**Local-first**

- No telemetry, no analytics, no unsolicited uploads; conversations, sessions, file history, attachments, and logs stay local. Observability data (metrics / traces / crash log) lives only in process memory and `.mewcode/crash.log` by default — **it is exported only when `MEWCODE_OTLP_ENDPOINT` is set explicitly**.
- The local server listens on `127.0.0.1` only by default, requires a Bearer token, validates `Origin`, sends security headers and CSP; v0.4.0 adds audit logging, bot rate limiting, TLS, and an explicit remote opt-in; from v0.5.0 API keys go to the system credential store by default.

---

## What's New in v0.5.0

> **Theme: credentials security, the Windows sandbox, observability, and large-repo performance.** See [CHANGELOG.md](CHANGELOG.md#050---2027-01-02) for the full list, [docs/security.md](docs/security.md) for the user-facing guide, and [docs/releases/v0.5.0.md](docs/releases/v0.5.0.md) for the release notes.

| Area | Change |
| --- | --- |
| Credential encryption | API keys are saved into the **system credential store**: Windows DPAPI, macOS Keychain (`security` CLI), or Linux Secret Service (`secret-tool`), falling back to `~/.mewcode/credentials.enc` (AES-256-GCM) + `credentials.key` (`0600`); `config.yaml` only carries an `api_key_stored` marker and no longer receives plaintext keys; `GET/PUT/DELETE /credentials` return metadata and stored provider IDs only, and audit events `credential.set` / `credential.delete` never include the key; the settings page shows keychain status and can remove a saved key |
| Windows sandbox | New `WindowsSandbox` (`job-object` driver): PowerShell 5.1 plus an embedded C# helper put each command into a Job Object, limiting process count (default 64), job committed memory (default 4096 MB), and job CPU time (unlimited by default, backed by the command timeout), and terminate the whole job when the parent exits, the command is cancelled, or it times out. **No filesystem-write or network isolation is provided**; `auto_allow` does not take effect on Windows (`autoAllowEnforced=false`) and commands still go through approval. `/config/current` adds `driver`, `filesystemRestricted`, `networkRestricted`, and `autoAllowEnforced`, and the settings page states these limits explicitly |
| Observability | New backend endpoints `GET /metrics`, `GET /traces?limit=` (default 100, max 500), and `GET /diagnostics/crash?limit=` (reads `.mewcode/crash.log`), all Bearer-protected. Local metrics cover HTTP requests, tool calls, LLM calls, turn latency, and the JVM; `MEWCODE_OBSERVABILITY` / `MEWCODE_OTLP_ENDPOINT` / `MEWCODE_OTEL_SERVICE_NAME` / `MEWCODE_OBSERVABILITY_SAMPLE_RATE` / `MEWCODE_OBSERVABILITY_SPAN_CAPACITY` control the switch, sampling, and OTLP export. **Data leaves the machine only when `MEWCODE_OTLP_ENDPOINT` is set explicitly.** Settings → Diagnostics → "Performance & Observability" is a read-only local panel (auto-refreshes every 5 s, can be turned off) |
| Large-repo performance | New `tool.impl.WorkspaceIndex`: an in-process index cached on disk as `~/.mewcode/cache/index-<hash>.json`, refreshed incrementally by file mtime/size and revalidated periodically; Glob and Grep share it (skipping `.git`, `node_modules`, etc.; Grep skips binaries and oversized files), so large repositories avoid repeated full-tree scans after the first pass |
| Long-session virtual scrolling | `frontend/src/perf/virtualTimeline.ts` deepened: incremental layout, row-height cache, visible-window calculation, and binary-search positioning, avoiding repeated full DOM measurement while scrolling long sessions; paired with the `scripts/perf/timeline-stress.mjs` stress script |
| Settings & hints | Model Providers: keychain status hints, remove-saved-key action, save flow aligned with the desktop app; Advanced → Sandbox: capability text per driver (`job-object` does not auto-approve); Diagnostics group gains "Performance & Observability" |
| Tests & docs | New backend tests (`CredentialStoreTest`, `CredentialApiTest`, `MetricsApiTest`, sandbox / index / Glob / Grep tests) and frontend/desktop tests (`PerformancePanel.test.tsx`, `credentials.test.ts`, etc.); docs updated: README (zh/en), `docs/security.md`, `docs/architecture.md`, `docs/tui.md`, `docs/releases/v0.5.0.md` |

> Everything from v0.4.0 — narrowed remote access, audit logging, bot verification/rate limiting, plugin trust, backup encryption, and CI/release automation — remains in place. See [CHANGELOG.md](CHANGELOG.md#040---2026-12-30).

---

## Installation

### Requirements

| How you run it | Requirements |
| --- | --- |
| Desktop installer | Windows 10/11 x64, macOS, or Linux; **no Java / Node required** (the installer bundles a jlink-trimmed JRE and the fat jar) |
| Portable zip | Windows 10/11 x64; extract and run `启动-mewcode.cmd` |
| Run from source / build yourself | JDK 21+, Node.js 20+, Git (Git Bash or Windows Terminal recommended on Windows) |
| Web / remote mode | JDK 21+ running `mewcode.jar`, or the desktop app's bundled backend |
| Command sandbox (optional) | Linux: `bwrap` (bubblewrap); macOS: built-in `sandbox-exec`; Windows: Job Object resource/lifetime sandbox (uses the built-in PowerShell 5.1; **no filesystem or network isolation**) |

> Release artifacts are built by GitHub Actions on `windows-latest`, `macos-latest`, and `ubuntu-latest`. **Windows is the primary validated platform**; macOS/Linux are covered by the build matrix and on-device smoke runs but less thoroughly. Installers are currently **unsigned** (see [Known Limitations](#known-limitations)).

### Three shapes

| Shape | Entry point | Notes |
| --- | --- | --- |
| Terminal TUI | `java -jar mewcode.jar` (or `.\dev.ps1`) | JLine raw mode + mordant Markdown rendering; works in a plain terminal. See the [TUI Manual](docs/tui.md) |
| Web UI | `java -jar mewcode.jar --remote` (or `.\dev.ps1 --remote`) | Embedded Javalin server listens on `127.0.0.1:18888` by default; the terminal prints a tokenized URL |
| Desktop app | `mewcode-<version>-setup.exe` / `mewcode-<version>-win-unpacked.zip` / macOS dmg / Linux AppImage, deb | Electron shell + bundled jlink-trimmed JRE + the same fat jar; double-click, no Java needed |

### A. Download an installer (recommended)

1. Download the artifact for your platform from [Releases](https://github.com/naxietian/Mewcode-ev-/releases):
   - **Windows**: `mewcode-<version>-setup.exe` (installer) or `mewcode-<version>-win-unpacked.zip` (portable)
   - **macOS**: `.dmg` (x64 / arm64; unsigned and not notarized — allow it under System Settings → Privacy & Security on first launch, or right-click → Open)
   - **Linux**: `.AppImage` or `.deb`
2. Verify the download (optional but recommended): each Release ships `SHA256SUMS`; `node scripts/verify-release.mjs <dir|version>` verifies a directory and its checksums.
3. The Windows installer is **not code-signed**, so SmartScreen shows "Unknown publisher" → More info → Run anyway.
4. First launch opens the welcome page without forcing a key: click "Configure model provider" or go to Settings → Model Providers, pick a preset (or add a custom provider), enter the API key (saved into the system credential store) or just the environment-variable name, save, and start chatting.
5. For the portable zip, **double-click `启动-mewcode.cmd`** (double-clicking `mewcode.exe` directly can crash on some machines due to the missing `--no-sandbox`).

> See [Data & Privacy](#data--privacy) for where data and configuration live. The desktop app prefers its bundled JRE and local `mewcode.jar`, so no system Java is needed.

### B. Run from source (TUI / Web)

Requires **JDK 21+** and **Node.js 20+**.

```powershell
# 1. Frontend (its output is packed into the jar under web/)
cd frontend
npm ci
npm run build

# 2. Backend fat jar (output: build\libs\mewcode.jar)
cd ..
.\gradlew.bat shadowJar          # Linux/macOS: ./gradlew shadowJar

# 3. Start
.\dev.ps1                        # incremental build + launch TUI in the current terminal
.\dev.ps1 --remote               # launch Web mode on 127.0.0.1:18888
.\dev.ps1 -p "Explain this project"  # non-interactive mode (PrintMode)
```

- After the Web server starts, the terminal prints a tokenized URL such as `Remote UI: http://127.0.0.1:18888/?token=...`; open that URL (the API requires `Authorization: Bearer <token>`). It binds `127.0.0.1` only by default; if the port is taken, use `--remote=127.0.0.1:<port>`.
- The TUI needs a real console (tty) to enter raw mode; running it from the IDEA Run window falls back to a dumb terminal — use the IDEA Terminal tab or Windows Terminal to run `.\dev.ps1`.
- `dev.ps1` only builds `shadowJar` and starts the backend: `-Test` runs tests, `-BuildOnly` builds and exits, `-Java <path>` picks a JDK, and any other arguments are passed through to the program.

### C. Build a desktop installer yourself

```powershell
# Order matters: frontend\dist → shadowJar → npm run dist
cd desktop
npm ci
npm run dist          # tsc build + jlink runtime + electron-builder (setup / zip / dmg / AppImage / deb)
```

- Output defaults to `desktop\release\`; pass `-c.directories.output=releaseNN` for a separate directory.
- Official releases should use `scripts/release.mjs` and the `Release` workflow (see [Release Process](#release-process)); a local `npm run dist` does not produce release metadata such as `SHA256SUMS`.

---

## Quick Start

### 1. Configure a model provider

- Open **Settings → Model → Model Providers** and pick a preset: **DeepSeek, OpenCode, Zhipu, LongCat, Jiyuan Ludong, Kimi, MiniMax, MiMo, Qwen**; or add a custom provider with a name, protocol (`anthropic` / `openai` / `openai-compat`), Base URL, model, and API key.
- You can enter the API key directly or just the environment-variable name (`api_key_env`), keeping the secret in the system environment; without `api_key_env`, providers fall back to `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`. **Precedence**: plaintext `api_key` in `config.yaml` (legacy compatibility) > system credential store (indexed by provider name) > `api_key_env` > protocol default environment variable.
- **Saving a key**: the desktop app and the Web settings page first write any newly entered key into the system credential store (Windows DPAPI / macOS Keychain / Linux Secret Service, falling back to the encrypted `~/.mewcode/credentials.enc` file), and only then write `config.yaml` (which contains metadata such as `api_key_stored: true`, never the plaintext key). If the credential write fails or the backend is unreachable, the save is aborted with an error instead of writing plaintext; only when a provider name contains characters that cannot be used as a keychain ID is the key still written the old plaintext way, with an explicit warning after saving.
- Presets support "Fetch models": query the vendor's `/models` with the current Base URL / API key, merge and deduplicate the result, and never lose already-selected/existing models.
- Saving in the desktop app writes `config.yaml` and calls `POST /config/reload` for hot reload — no process restart needed.
- With no usable provider, `--remote` mode still starts and shows the welcome page to guide configuration; TUI and `-p` require at least one usable provider.

### 2. Start a conversation

- `Enter` sends, `Shift+Enter` inserts a newline (`Ctrl+J` in the TUI); `/` opens the slash menu, `@` references workspace files.
- The permission selector under the composer switches between view-only / edit in workspace / full access (TUI: `Shift+Tab` cycles; `/plan` enters plan mode).
- The model menu at the composer's bottom-right switches models and reasoning effort; the bottom-left button attaches images/files (Web and desktop).
- Drag the composer's top edge to resize; drag the sidebar's right edge; drag the terminal's top edge (up to 70 vh).
- While a turn runs, turn on "Guide mode" in the queue bar to inject plain-text messages into the current task at step boundaries; the normal queue sends after the current turn ends.
- `⌘K` / `Ctrl+K` opens the global command palette (new/switch session, settings, theme, etc.).
- `/` slash menu: type to filter, `↑/↓` to select, `Enter` to run, `Tab` to complete, `Esc` to close.

| I want to… | How |
| --- | --- |
| Switch model | Composer model menu; or `POST /model` (hot switch, session uninterrupted) |
| Change reasoning effort | Temporarily from the composer model menu; per-provider default under Settings → Model Providers → Advanced |
| Change permissions | Composer permission selector; TUI `Shift+Tab`; or `POST /permission/mode` |
| Plan first | Type `/plan`, investigate, get a plan, and leave plan mode after `ExitPlanMode` is approved |
| Rewind | Message checkpoint / `/rewind`; undo after rewinding |
| Fork a session | Fork from a user message (keeps prefix conversation, todos, and file history) |
| Rename/pin/archive/delete sessions | Sidebar session "…" menu |
| Back up | Settings → Backup & Restore (password encryption in v0.4.0) |
| Proxy | Settings → Network Proxy |
| Plugins | Settings → Plugins (install from directory or zip, enable/disable, uninstall; confirm trust before install) |
| Bots | Settings → Bots (status, test message); inbound webhook is `POST /bots/events/<channel>` |
| Language | Settings → General → Language (简体中文 / English) |
| Update | Desktop banner or Settings → About |

---

## Configuration

### Lookup order

Configuration files are searched in this order, later ones overriding earlier ones field-by-field:

1. The positional `configPath` argument on the command line (the first positional argument other than `-p`'s prompt);
2. The path in `MEWCODE_CONFIG`;
3. `~/.mewcode/config.yaml` (user level);
4. `./.mewcode/config.yaml` (current workspace);
5. `./.mewcode/config.local.yaml` (current-workspace local override, usually not committed).

> An explicit path (1 or 2) is read alone and 3–5 are not merged. When the desktop app redirects its home/user-data, it resolves home in the order `MEWCODE_HOME` → user profile → `%LOCALAPPDATA%\mewcode-home` → `data\` next to the exe → temp dir, and reads `<home>/.mewcode/config.yaml`; the desktop settings page writes that file.

### Example

```yaml
# .mewcode/config.yaml (field names are snake_case)
providers:
  - name: deepseek
    protocol: openai-compat       # anthropic | openai | openai-compat
    base_url: https://api.deepseek.com
    model: deepseek-chat
    api_key_env: DEEPSEEK_API_KEY # recommended: only the env-var name; no key in the config file
    # api_key: sk-xxx             # legacy compatibility: plaintext on disk (not recommended; newly saved keys go to the credential store)
    # api_key_stored: true        # marker written by desktop saves: the key is in the credential store (a marker only, never the key)
    thinking: false
    reasoning_effort: high        # optional: low | medium | high (defaults to model/provider)
    context_window: 128000        # auto-probed / inferred from model name when omitted
    max_output_tokens: 8192

permission_mode: default          # default | acceptEdits | bypassPermissions (plan is entered via /plan)

enable_subagents: true            # three agent toggles (defaults: subagents on, coordinator off, fork on)
enable_coordinator_mode: false
enable_fork: true
max_subagent_depth: 1             # 0–5, default 1; 0 forbids spawning, 1 allows one level

sandbox:
  enabled: true
  auto_allow: true                 # effective only when the sandbox provides filesystem isolation (Linux/macOS); not on Windows Job Object
  network_enabled: false           # Linux/macOS only; the Windows Job Object does not isolate the network

attachments:
  max_workspace_bytes: 524288000  # total workspace attachments (default 500 MiB)
  max_session_bytes: 209715200    # per-session referenced attachments (default 200 MiB)

proxy:
  enabled: false                  # enabled when true or when host is set; false explicitly disables
  host: 127.0.0.1
  port: 7890
  no_proxy: "localhost,127.0.0.1,::1,.internal"

security:                          # security switches (equivalent to CLI flags; full semantics in docs/security.md §2.6)
  allow_remote: false              # true is equivalent to --allow-remote; non-loopback bind_host requires it
  bind_host: 127.0.0.1             # default 127.0.0.1
  audit_log: true                  # on by default; false disables
  rate_limit_requests: 0           # non-bot API rate limit (requests/window), 0 = off; bot webhooks stay at 60/60s regardless
  plugin_trust: null               # null = trust all local plugins; a list restricts install/enable to named plugins
  backup_encryption: optional      # optional (default) | required | off
  protect_sensitive_files: true    # workspace file API refuses .env and other sensitive files
  # tls_cert: /path/cert.pem       # configure together with tls_key to enable HTTPS/WSS (startup-time)
  # tls_key: /path/key.pem
  # cors_origins: []

mcp_servers:
  - name: filesystem
    command: npx
    args: ["-y", "@modelcontextprotocol/server-filesystem", "."]

hooks: []

bots:
  enabled: true
  default_project: D:/work/demo
  channels:
    - name: my-bot
      type: generic               # generic | feishu | lark | wecom | onebot
      enabled: true
      webhook_url: https://example.com/hook
      token: change-me            # inbound check: X-Bot-Token / ?token= / OneBot Authorization: Bearer
      # Official verification/decryption (v0.4.0; strongly recommended for public callbacks; see docs/security.md §4):
      # verification_token: <Feishu/Lark event verification token>
      # encrypt_key: <Feishu/Lark event encrypt key>
      # encoding_aes_key: <WeCom EncodingAESKey>
      # corp_id: <WeCom CorpID>
      # secret: <OneBot HMAC-SHA1 signing secret>
      allow_from: []
      project: D:/work/demo
```

### Reference

| Key | Default | Notes |
| --- | --- | --- |
| `providers[]` | — | Provider list: `name` / `protocol` / `base_url` / `model` / `api_key` (legacy) / `api_key_stored` (credential-store marker) / `api_key_env` / `thinking` / `reasoning_effort` / `context_window` / `max_output_tokens` / `models`; the first provider is the default |
| `permission_mode` | `default` | `default` / `acceptEdits` / `bypassPermissions` (`plan` via `/plan` or TUI `Shift+Tab`) |
| `enable_subagents` | `true` | Master switch; when off, coordinator mode and session fork are disabled too |
| `enable_coordinator_mode` | `false` | Coordinator mode; takes precedence over fork, which then has no effect |
| `enable_fork` | `true` | Session fork; needs subagents on and coordinator off |
| `max_subagent_depth` | `1` | Subagent recursion depth 0–5; at the limit the `Agent` tool is hidden and the server guards execution; hot-reloadable |
| `sandbox.enabled` | `false` (off when unconfigured) | Command sandbox: Linux `bwrap` / macOS `seatbelt` (filesystem + network isolation); Windows `job-object` (process-count / job-memory / CPU-time limits and parent-child cleanup, **no filesystem / network isolation**). Enable it in `config.yaml` or Settings → Advanced → Sandbox |
| `sandbox.auto_allow` | `true` | Auto-approve commands inside the sandbox (rule-file deny/ask still applies first); effective only when the sandbox truly provides filesystem isolation — **not on Windows Job Object** (approval still applies) |
| `sandbox.network_enabled` | `false` | Whether the sandbox allows network access (Linux/macOS only; Windows does not isolate the network) |
| `attachments.max_workspace_bytes` | `524288000` | Workspace attachment total (500 MiB) |
| `attachments.max_session_bytes` | `209715200` | Per-session attachment cap (200 MiB) |
| `proxy.enabled` | inferred from `host` | `false` disables; `true`, or omitted with `host` set, enables; unset falls back to env vars |
| `proxy.host` / `proxy.port` | — | Proxy host and port (`host` required when enabled, `port` 1–65535) |
| `proxy.no_proxy` | empty | Comma-separated bypass hosts/suffixes; `localhost` / `127.0.0.1` / `::1` are always bypassed |
| `security.allow_remote` | `false` | Equivalent to `--allow-remote`; a non-loopback `bind_host` is rejected without it |
| `security.bind_host` | `127.0.0.1` | Listen address; non-loopback requires `allow_remote: true` |
| `security.tls_cert` / `tls_key` | empty | Configure together to enable HTTPS/WSS (startup-time) |
| `security.audit_log` | `true` | Audit log is on by default; `false` disables it |
| `security.rate_limit_requests` / `rate_limit_window_seconds` | `0` / `60` | Rate limit for non-bot APIs (requests/window); `0` = off. Bot webhook limiting is fixed at 60/60s by default |
| `security.plugin_trust` | `null` | `null` = trust all local plugins; a list allows only named plugins to install/enable/load components |
| `security.backup_encryption` | `optional` | `optional` (encrypt only with a password) / `required` (no password → export 400 `password_required`) / `off` (password → export 400 `encryption_disabled`) |
| `security.protect_sensitive_files` | `true` | Workspace file API refuses sensitive files (`.env`, keys, etc.) |
| `security.cors_origins` | `[]` | Extra allowed cross-origin sources when `allow_remote` is on |
| `mcp_servers[]` | `[]` | MCP servers: `name` + `command`/`args`/`env` (stdio) or `url`/`headers` (HTTP) |
| `hooks[]` | `[]` | Hooks: `id` / `event` / `condition` / `type` / `command` / `message` / `url` / `method` / `headers` / `body` / `reject` / `once` / `async` / `on_error` / `timeout` |
| `bots.enabled` | `true` | Master bot switch; per-channel `enabled` still applies |
| `bots.default_project` | empty | Default workspace when a channel has no `project` |
| `bots.channels[]` | `[]` | Channel: `name` (unique) / `type` (`generic`/`feishu`/`lark`/`wecom`/`onebot`) / `enabled` / `webhook_url` / `token` / `allow_from` / `project`; OneBot outbound uses `api_url`; official security fields as in the example and [docs/security.md](docs/security.md) §4 |

### Environment variables

| Variable | Purpose |
| --- | --- |
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` | Default API keys for the matching protocol (`api_key_env` overrides) |
| `MEWCODE_CREDENTIAL_BACKEND` | Credential store backend: `auto` (default) / `dpapi` / `keychain` / `secret-service` / `file`; also settable via `-Dmewcode.credential.backend=...` |
| `MEWCODE_OBSERVABILITY` | Master observability switch (on by default; `0` / `false` / `off` / `no` disables it and turns metric/span recording into no-ops) |
| `MEWCODE_OTLP_ENDPOINT` | OTLP/HTTP base endpoint (e.g. `http://localhost:4318`); **metrics and spans are exported only when this is set** — otherwise everything stays local |
| `MEWCODE_OTEL_SERVICE_NAME` | OTLP `service.name` resource attribute (default `mewcode`) |
| `MEWCODE_OBSERVABILITY_SAMPLE_RATE` | Trace sampling ratio in `[0, 1]` (default `1.0`) |
| `MEWCODE_OBSERVABILITY_SPAN_CAPACITY` | Recent-span ring buffer capacity (default `1000`, range 1–100000) |
| `MEWCODE_CONFIG` | Explicit config file path |
| `MEWCODE_HOME` | Override home for desktop/runtime (where config and user-level data live) |
| `MEWCODE_USER_DATA` | Override the desktop userData directory (logs, update cache, temp files) |
| `MEWCODE_AUDIT_LOG` | Override the audit log path (default `~/.mewcode/audit.log`, `0600`) |
| `MEWCODE_BOT_RATE_LIMIT` | Bot inbound rate limit (requests/min, default 60; positive integer; `0` disables) |
| `MEWCODE_PROXY` / `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` | Proxy fallback when `proxy` is not enabled in config |
| `MEWCODE_NO_PROXY` / `NO_PROXY` | Proxy bypass list (`MEWCODE_NO_PROXY` wins) |
| `MEWCODE_JAVA` | JDK used for running/building (`dev.ps1` prefers it) |
| `MEWCODE_UPDATE_AUTOCHECK` / `MEWCODE_UPDATE_CHECK_DELAY_MS` | Disable auto-update checks / adjust the check delay (desktop) |
| `MEWCODE_UPDATE_FEED` / `MEWCODE_UPDATE_CACHE_DIR` | Override the update feed / update cache dir (desktop) |
| `WIN_CSC_LINK` / `CSC_KEY_PASSWORD` | Enable Windows code signing on release builds (optional; skipped when unset) |

> Also `MEWCODE_ALLOW_MULTI=1` (allow multiple desktop instances) and `MEWCODE_SANDBOX=1` (force the sandbox environment in the desktop app). Environment variables named by `api_key_env` are read at startup and on hot reload; observability environment variables are parsed once when the `--remote` service starts.

### Hot reload

- Saving in the desktop settings page writes `config.yaml`, calls `POST /config/reload`, and refreshes the in-app config snapshot without closing dialogs or reloading the page; after writing it attempts to tighten the file to `0600`.
- `POST /config/reload` re-reads the config file used at startup, validates it, and applies the hot-reloadable fields at once: providers/models, MCP servers, Hooks, sandbox, attachment quotas, the three agent toggles plus recursion depth, proxy, and bots. On failure the old config is kept and an error is returned; on success it writes the audit event `config.reload`.
- In the TUI, restart after editing the file. In Web mode use "Reload configuration" in Settings to trigger it (in pure browser mode the backend does not write the config file, so edit `config.yaml` directly for provider changes).
- Startup-only settings — listen address/port, TLS certs, data directories — still require a restart.

---

## Command Line

```text
mewcode [options] [configPath]

  -p "prompt"               One-shot non-interactive run; prints the result and exits
  --output-format <fmt>     text | stream-json (with -p; stream-json emits one event per line)
  --remote[=addr]           Start the remote service (Web + API + SSE/WS + terminal), default 127.0.0.1:18888
  --allow-remote            With --remote only: explicitly allow binding a non-loopback address (e.g. 0.0.0.0:18888)
  --tls-cert <pem>          With --remote only: TLS certificate (PEM); must be paired with --tls-key
  --tls-key <pem>           With --remote only: TLS private key (PEM); enables HTTPS/WSS
  --teammate                Teammate process entry point (spawned by the lead agent/coordinator, not used manually)
  [configPath]              Explicit config file path (same as MEWCODE_CONFIG)
```

- **TUI**: run with no arguments (or `.\dev.ps1`). Key bindings, slash commands, permission modes, and limitations are in [docs/tui.md](docs/tui.md).
- **`-p` print mode**: one-shot execution for scripts and CI; `stream-json` makes tool calls and results easy to parse.
- **`--remote`**: prints `Remote UI: http://127.0.0.1:<port>/?token=<token>` and the Bearer token at startup; Web and desktop access REST / SSE / WebSocket with that token.
  - Binds `127.0.0.1` only by default; specify an address with `--remote=127.0.0.1:9000` or `--remote=0.0.0.0:9000`.
  - Binding a non-loopback address (`0.0.0.0`, a LAN IP, a hostname, `::`, …) **requires** `--allow-remote`, otherwise startup is refused with a non-zero exit. Use it only when you genuinely need cross-machine access, and **enable TLS**.
- **TLS**:

```bash
# Local use: keep the default loopback
java -jar build/libs/mewcode.jar --remote

# Cross-machine access: explicit opt-in + TLS (PEM certificates)
java -jar build/libs/mewcode.jar --remote=0.0.0.0:18888 --allow-remote \
  --tls-cert /path/to/cert.pem --tls-key /path/to/key.pem
```

  `--tls-cert` and `--tls-key` must be provided together and readable; otherwise startup fails. Once enabled, the URL and tokenized entry become `https://`. Security semantics, auditing, and rate limiting are in [docs/security.md](docs/security.md).
- **`--teammate`**: internal entry point (`--teammate --team-name <t> --agent-name <n>`), spawned by coordinator mode; not meant to be invoked manually.
- There is no `--help` / `--version`; argument and config errors print `Configuration error: ...` and exit non-zero.

---

## Security & Privacy

**Local-first is the default design**: no telemetry, no analytics, no unsolicited uploads; sessions, attachments, file history, logs, and keys stay on your machine. Outbound network access happens only where you configure or trigger it: the model provider `base_url`, MCP servers, Hooks HTTP, skill installs (GitHub / skills.sh), desktop update checks (GitHub Releases), IM bot channel webhooks, forwarding through the proxy when enabled (the Electron updater and bot outbound do not use the app `proxy`), and OTLP metric/trace export only when `MEWCODE_OTLP_ENDPOINT` is configured explicitly.

Since v0.4.0, the security defaults include:

- **Narrower exposure**: `--remote` binds loopback only; non-loopback needs `--allow-remote`; TLS is optional.
- **Auth and response hardening**: high-entropy random Bearer token (constant-time compare), `Origin`/`Host` validation, security headers on all responses, strict CSP.
- **Auditing**: on by default at `~/.mewcode/audit.log` (`0600`, JSONL entries `{ts,event,actor,ip,detail}`, no keys/passwords), readable through `GET /audit`.
- **Bots**: `/bots/events/*` rate limiting (60/min per IP + channel, 429 + `Retry-After`); shared-token checks fail closed; official verification/decryption for Feishu, WeCom, and OneBot.
- **Security config section**: one `security:` block for bind/remote, TLS, audit, API rate limiting, plugin allowlist, backup encryption policy, and sensitive-file protection (see [docs/security.md](docs/security.md) §2.6).
- **Plugins**: installs require `trusted=true` (confirmed every time, cannot be bypassed), optionally combined with the `security.plugin_trust` allowlist; plugins can execute arbitrary commands/processes, so **install only from sources you trust**.
- **Backups**: optional password encryption (`.mewbackup`: PBKDF2-HMAC-SHA256 210000 + AES-256-GCM); automatic snapshot before import (unencrypted `pre-import-*.zip`, or encrypted `pre-import-*.mewbackup` when a password is set); `?includeConfig=false` excludes config from a full backup and `?settingsOnly=true` exports config only.
- **Config**: `api_key_env` recommended; `config.yaml` tightened to `0600` after desktop save and backend load (POSIX).
- **Controllable actions**: permission modes + approval/allowlists + Hook interception; optional OS sandbox on Linux/macOS; no sandbox on Windows (regular permission checks and approvals apply).
- **Supply chain**: CI gates, automated releases and artifact verification, `SHA256SUMS`, CycloneDX SBOM (`scripts/sbom.mjs`), dependency audits; installers are unsigned (stated honestly).

Since v0.5.0, additionally:

- **Credential storage**: API keys are written to the system credential store by default (Windows DPAPI / macOS Keychain / Linux Secret Service), falling back to `~/.mewcode/credentials.enc` (AES-256-GCM) + `credentials.key` (`0600`); `config.yaml` keeps only an `api_key_stored` marker; `/credentials` returns metadata only and audit events `credential.set` / `credential.delete` never contain the key.
- **Windows sandbox**: a Job Object limits process count, job memory, and CPU time, and cleans up the whole job when the parent exits, the command is cancelled, or it times out; **no filesystem or network isolation is provided**, and `auto_allow` does not take effect on Windows (commands still require approval).
- **Observability**: `GET /metrics`, `GET /traces`, `GET /diagnostics/crash`, and the "Performance & Observability" settings panel are all read-only views of local data; nothing is exported by default — only an explicitly configured `MEWCODE_OTLP_ENDPOINT` receives exports; `MEWCODE_OBSERVABILITY=0` disables everything.

**Not covered / know these**: credential-storage limits — macOS writes through the `security` CLI with `-w <secret>`, so the secret briefly appears in the process command line; when the system keychain / `secret-tool` is unavailable, MewCode falls back to an encrypted file whose key file is readable by the same user (no protection against malicious same-user processes); legacy plaintext `api_key` entries remain supported and are not migrated automatically. Installers are unsigned and macOS has no auto-update; the Windows sandbox is resource/lifetime isolation only (no filesystem/network isolation, `auto_allow` does not apply), and the Linux/macOS sandboxes are not hard isolation; the audit log has no tamper protection (it rotates one `audit.log.1` at 10 MiB); rate limiting is in-process and in-memory; observability data lives in process memory plus the local `crash.log`, and whatever OTLP exports contain (routes, tool names, latency, status codes, etc.) reaches the endpoint you configure; plugins have no signature/marketplace; bots are text-only with no durable queue/retry and their outbound does not use the app proxy; the updater uses the system proxy; the local service has no user system (the token *is* full access) — never share the token or expose `--remote` raw to the internet.

- Full user-facing security guide (commands, examples, algorithms, error codes, checklists): [`docs/security.md`](docs/security.md)
- Vulnerability reporting, security model, supported versions, out-of-scope: [`SECURITY.md`](SECURITY.md) (report privately via [GitHub Security Advisories](https://github.com/naxietian/Mewcode-ev-/security/advisories/new) — **do not** open a public issue)
- Bot official verification/decryption fields and examples: [`docs/02-protocol/bots-webhook-verification.md`](docs/02-protocol/bots-webhook-verification.md)

### Data & Privacy

| Data | Location |
| --- | --- |
| User config | `~/.mewcode/config.yaml` (`0600`; or whichever workspace config the lookup order selects) |
| Credential store | Windows: `~/.mewcode/credentials.dpapi` (DPAPI); macOS: login keychain (service `com.mewcode.credentials`, account = provider name); Linux: Secret Service (`secret-tool`, attribute `service=com.mewcode.credentials`); fallback: `~/.mewcode/credentials.enc` (AES-256-GCM) + `~/.mewcode/credentials.key` (`0600`); `~/.mewcode/credentials.index` records stored provider IDs only |
| Audit log | `~/.mewcode/audit.log` (`0600`, override with `MEWCODE_AUDIT_LOG`; never in the workspace) |
| Observability data | Metrics and recent spans live in process memory only (default 1000 spans, cleared on restart); crash log `<cwd>/.mewcode/crash.log` (read by `/diagnostics/crash`); exported only when `MEWCODE_OTLP_ENDPOINT` is configured |
| Workspace index cache | `~/.mewcode/cache/index-<workspace-hash>.json` (shared by Glob/Grep; rebuilt automatically if deleted) |
| User-level extension data | Under `~/.mewcode/`: `memory/`, `skills/`, `commands/`, `agents/`, `permissions.yaml`, `prompt_history.jsonl`, `backups/`, `plugins/`, … |
| Workspace data | `<workspace>/.mewcode/`: `sessions/` (session JSONL and tool results), `attachments/` (attachment bytes), `file-history/` (checkpoints and rewind snapshots), `memory/`, `skills/`, `commands/`, `agents/`, `plans/`, `tasks/`, `teams/`, `worktrees/`, `permissions.yaml`, `permissions.local.yaml`, … |
| Desktop runtime data | `%LOCALAPPDATA%\mewcode-desktop` (`logs/`, `update-cache/`, `tmp/`, …); override with `MEWCODE_USER_DATA` |
| Desktop home | Resolved as `MEWCODE_HOME` → user profile → `%LOCALAPPDATA%\mewcode-home` → `data\` next to the exe → temp dir; config is `<home>/.mewcode/config.yaml` |
| Plugin packages | `~/.mewcode/plugins/<name>/`; enablement in `~/.mewcode/plugins/registry.json`; not included in backups |
| Backup archives | The zip or `.mewbackup` you save/download at export time; treat as sensitive when it includes configuration (and API keys) |

> Add the workspace `.mewcode/` to your project `.gitignore`; sessions, attachments, checkpoints, and plan files live there by default. Conversations, session history, file history, attachments, and logs stay on your machine — delete the corresponding directory to remove them; attachment bytes live in `.mewcode/attachments/` (only references and hashes go into the session JSONL). API keys are never written to logs; from v0.5.0 newly saved keys are not written to `config.yaml` and a full backup does not contain them by default; **legacy plaintext `api_key` entries still end up in the archive when `includeConfig` is used** (protected by the password when exported encrypted). Conversations, sessions, and attachments are not uploaded, except to the model/bot/MCP/OTLP targets you configured.

---

## Documentation Index

| Document | Contents |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | Architecture: component/request-flow diagrams (Mermaid), module map (including credential store, sandbox drivers, observability, workspace index), events/SSE/WS, permissions and sandbox, hot reload, data directories, security boundaries, extension points |
| [docs/tui.md](docs/tui.md) | TUI manual (verified against source): launch, arguments, keys, 13 built-in commands, custom commands, permissions and plan mode, differences from Web/desktop, troubleshooting |
| [docs/security.md](docs/security.md) | User-facing security guide: loopback/token, `--allow-remote`/TLS, audit, rate limits, headers, plugin trust, Hooks/MCP risks, bot verification, encrypted backups, **credential storage**, `api_key_env`, `0600`, **Windows sandbox & observability data plane**, SBOM, gaps |
| [SECURITY.md](SECURITY.md) | Vulnerability reporting (GitHub Security Advisories), supported versions, security model and default defenses, out-of-scope |
| [CHANGELOG.md](CHANGELOG.md) | Version history (Keep a Changelog; v0.1.0 → v0.5.0) |
| [docs/testing.md](docs/testing.md) | Test layers and commands: JUnit, Vitest/coverage baselines, Electron E2E, performance benchmarks, model contract tests, SBOM, `qa.mjs` quality gate |
| [docs/release-process.md](docs/release-process.md) | Release process: versioning, tags, automated CI release, artifact verification, rollback, hotfixes, signing status |
| [docs/02-protocol/transport.md](docs/02-protocol/transport.md) | HTTP / SSE / WebSocket transport contract and endpoint list (v1.16) |
| [docs/02-protocol/events.md](docs/02-protocol/events.md) | Event contract: types, fields, replay, and compatibility rules (v1.15) |
| [docs/02-protocol/bots-webhook-verification.md](docs/02-protocol/bots-webhook-verification.md) | Bot official verification/decryption: fields, algorithms, examples, error codes |
| [docs/releases/](docs/releases/) | Per-version release notes (since v0.1.8; v0.5.0 in `v0.5.0.md`) |
| [docs/01-architecture.md](docs/01-architecture.md) | Early four-party boundaries and invariants (v1.0, historical reference) |
| [docs/04-tui-manual.md](docs/04-tui-manual.md) | Legacy TUI manual (v0.3.x snapshot; see `docs/tui.md` for the new one) |
| [docs/03-frontend/](docs/03-frontend/) | Frontend design, acceptance material, screenshots (`screenshots/`), and archived proposals |
| [docs/00-progress.md](docs/00-progress.md) | Development progress, milestones, and validation records (including v0.4.0 and v0.5.0) |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Contribution guide: environment, build, tests, style, PR flow, commit messages, license |
| [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) | Code of Conduct (Contributor Covenant 2.1) |
| [.github/ISSUE_TEMPLATE/](.github/ISSUE_TEMPLATE/) · [PR template](.github/PULL_REQUEST_TEMPLATE.md) | Issue forms (bug / feature / config) and PR template |

---

## Architecture Overview

```mermaid
flowchart LR
    subgraph Clients["Shells (same core)"]
        TUI["TUI<br/>JLine + TEA"]
        WEB["Web frontend<br/>React 19 + Mantine"]
        DESK["Electron desktop<br/>bundled JRE + process manager"]
        BOT["IM bots<br/>Feishu / WeCom / OneBot / Webhook"]
    end

    subgraph Remote["Remote service (--remote)"]
        RS["RemoteServer<br/>Javalin: REST + SSE + WS + terminal WS"]
        SEC["Security<br/>Bearer · Origin · headers/CSP · audit · rate limit · TLS"]
        CRED["CredentialStore<br/>DPAPI · Keychain · Secret Service · AES-GCM fallback"]
        OBS["Observability<br/>Metrics · Tracer · OTLP export"]
        BOTM["BotManager / BotSecurity<br/>verify · decrypt · channels"]
    end

    subgraph Core["Java 21 core"]
        AG["Agent loop<br/>streaming execution"]
        TOOLS["Tools<br/>files / Bash / MCP / Skills / subagents"]
        PERM["Permissions & approval<br/>+ sandbox + Hooks"]
        CFG["Config / sessions / memory / compaction"]
        LLM["LLM clients<br/>Anthropic / OpenAI / Compat"]
    end

    TUI --> AG
    WEB --> RS
    DESK --> WEB
    DESK --> RS
    BOT --> BOTM
    BOTM --> RS
    RS --> SEC
    RS --> CRED
    RS --> OBS
    RS --> AG
    RS --> CFG
    CFG --> CRED
    AG --> LLM
    AG --> TOOLS --> PERM
    AG --> CFG
```

- One-line modules: **`remote/`** owns the protocol and entry-point security; **`agent/`** is the Agent loop; **`tool/` + `permission/` + `sandbox/` + `hook/`** decide *what may happen* (`sandbox/` includes the Windows Job Object implementation; `tool/impl/WorkspaceIndex` backs the large-repo index); **`llm/`** adapts the three wire protocols; **`session/` + `memory/` + `compact/` + `prompt/`** manage context and persistence; **`subagent/` + `teams/`** cover multi-agent work; **`plugin/` + `skill/` + `command/` + `mcp/`** are the extension surface; **`bot/`**, **`backup/`**, and **`security/`** cover bots, backup, and audit/rate-limit/TLS/**credential storage**; **`obs/`** covers metrics, traces, and OTLP export; **`tui/`** is the terminal shell; `frontend/` and `desktop/` are the Web/desktop shells.
- Detailed component diagrams, a request sequence, session events/SSE/WS, hot reload, data directories, and security boundaries: [`docs/architecture.md`](docs/architecture.md).

---

## Development Guide

### Environment and build

- **JDK 21+**, **Node.js 20+**, Git.
- Build order: `frontend` (`npm run build` → `frontend/dist`, packed into the jar under `web/`) → `gradlew shadowJar` (`build/libs/mewcode.jar`) → desktop `npm run dist` (jlink runtime + `electron-builder`).
- One quality gate: `node scripts/qa.mjs` (backend tests + frontend tests/coverage + desktop tests/typecheck + builds).

```powershell
# Unified gate
node scripts/qa.mjs

# Individually
.\gradlew.bat test              # backend tests (JUnit 5)
cd frontend; npm test           # frontend tests (Vitest)
cd frontend; npm run test:coverage
cd desktop; npm test            # desktop tests
cd desktop; npm run typecheck

# Optional real checks
node scripts/e2e/drag-e2e.mjs        # Electron + CDP drag E2E (needs a display)
node scripts/contract/llm-contract.mjs   # real model contract tests (bring your own provider key; auto-SKIP without env vars; mock OpenAI-compat end-to-end verified locally)
node scripts/sbom.mjs                    # generate a CycloneDX SBOM
```

- `.\dev.ps1 -Test` runs tests; `-BuildOnly` builds only; `-SkipBuild` starts without building.
- E2E and acceptance scripts live in `scripts/` (`e2e/`, `perf/`, `contract/`, `accept-*`, `smoke-terminal`, …) and `desktop/scripts/`; some require a real desktop session or a mock model — see [`docs/testing.md`](docs/testing.md).
- Terminal features depend on ConPTY; restricted environments without a console skip those tests automatically (e.g. `TerminalSmokeTest`).

### Repository layout

```text
src/main/java/com/mewcode/
  MewCode.java   entry: argument parsing and TUI / -p / --remote / --teammate dispatch
  agent/         Agent loop, streaming execution, and events
  tool/          tool registry and built-in tools (impl/; includes WorkspaceIndex)
  permission/    permission decisions, modes, and rule files
  sandbox/       sandbox and command execution constraints (bwrap / seatbelt / Windows Job Object)
  llm/           model clients (Anthropic / OpenAI / openai-compat) and reasoning effort
  remote/        Javalin server, SSE/WS, static assets, file/backup/config endpoints
  remote/protocol/  token, Origin, event encoding/buffering/serialization, SSE sink
  security/      audit log, bot rate limiting, TLS loading, credential store (CredentialStore)
  obs/           observability: metrics (Metrics), traces (Tracer), OTLP export (OtlpExporter)
  bot/           IM bot channels, BotManager, official verification/decryption
  plugin/        plugin package manager; backup/ backup and encryption
  tui/           JLine TUI (tea runtime and dialogs)
  subagent/ teams/ worktree/ skill/ mcp/ hook/ memory/ command/
  compact/       context compaction
  session/ history/ filehistory/ plan/ todo/ task/ teams/
  config/        config loading, validation, NetworkProxy, AppConfig
frontend/        React 19 + Vite + Mantine + CodeMirror + xterm Web UI
desktop/         Electron shell: process management, window, config persistence, packaging, updates
docs/            architecture, protocol, TUI manual, security, testing, release notes, acceptance records
scripts/         qa / release / verify-release / sbom / e2e / perf / contract scripts
.github/workflows/  ci.yml (CI gate) and release.yml (automated release)
```

### Contributing

Environment requirements, code style, commit messages, PR flow, and licensing are in [`CONTRIBUTING.md`](CONTRIBUTING.md); participation implies agreement with [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md). Use the [issue templates](.github/ISSUE_TEMPLATE/) for bugs and feature requests; report security vulnerabilities privately ([`SECURITY.md`](SECURITY.md)).

---

## Release Process

Full steps, rollback, and hotfix handling are in [`docs/release-process.md`](docs/release-process.md). Key points:

1. Prepare the version and `docs/releases/<tag>.md` (from v0.4.0, `scripts/release.mjs` helps validate/bump and build).
2. Tag and push (`git tag vX.Y.Z && git push origin vX.Y.Z`), or run the `Release` workflow manually from Actions.
3. `Release` builds on `windows-latest` / `macos-latest` / `ubuntu-latest`: frontend → shadowJar → backend tests → desktop packaging → artifacts/checksums → `verify-release` verification; a failing test gate blocks the release.
4. The workflow publishes a real Release directly (`draft: false`) with `docs/releases/<tag>.md` as its notes; auto-update reads the published Release.
5. Signing: Windows builds call `signtool` when `WIN_CSC_LINK` and `CSC_KEY_PASSWORD` are set; otherwise signing is skipped (non-blocking). macOS builds are currently unsigned and unnotarized.
6. For local builds use `scripts/release.mjs` (`--dry-run` to rehearse) or `desktop/npm run dist`; CI is the source of truth for release artifacts.

---

## Known Limitations

- **Installers are unsigned**: Windows shows a SmartScreen prompt on first launch; macOS is unsigned/unnotarized and auto-update is unavailable there (install new versions manually). macOS/Linux are secondary validation platforms in the release matrix; Windows is primary.
- **Credential storage has limits**: OS keychain / DPAPI / Secret Service are integrated, with an AES-256-GCM encrypted-file fallback; however, macOS writes through the `security` CLI with `-w <secret>`, so the secret briefly appears in process arguments, and when `security` / `secret-tool` is unavailable the encrypted file and its `0600` key file are readable by the same user — none of this protects against malicious same-user processes; legacy plaintext `api_key` entries remain supported and are not migrated automatically.
- **Windows sandbox is resource/lifetime isolation only**: the Job Object (`driver=job-object`) limits process count (default 64), job committed memory (default 4096 MB), and optional CPU time (unlimited by default, backed by the command timeout), and terminates the whole job when the parent exits, the command is cancelled, or it times out; **it provides no filesystem-write or network isolation** (`filesystemRestricted` / `networkRestricted` are always `false`), `sandbox.auto_allow` does not take effect on Windows, and commands still follow the approval flow; AppContainer is not used. Linux/macOS sandboxes rely on `bwrap` / `sandbox-exec` and are not hard isolation either.
- **Observability data lives in memory and a local log**: metrics and recent spans (default 1000) stay in process memory and are cleared on restart; `/diagnostics/crash` only parses `.mewcode/crash.log`; OTLP export is enabled only with an explicit `MEWCODE_OTLP_ENDPOINT` and is best-effort (failures are logged and never block requests); exported data may include routes, tool names, latency, and status codes — evaluate the receiving endpoint's privacy yourself; `MEWCODE_OBSERVABILITY=0` disables everything.
- **The workspace index is an in-process cache**: cached under `~/.mewcode/cache/` keyed by workspace hash, refreshed incrementally by mtime/size and revalidated periodically; a file rewritten externally within the same second at an unchanged size may briefly hit a stale entry; `.git`, `node_modules`, binaries, and oversized files are excluded from Grep; the index is not shared across processes.
- **No image/file attachments or settings/plugins/bots/backup UIs in the TUI**: attachments and settings pages exist only in Web and desktop; the TUI needs a real console (tty); the terminal panel and todo panel are Web/desktop features. See [`docs/tui.md`](docs/tui.md).
- **i18n covers core interactions only**: welcome page, composer, approval/ask cards, banners, status bar, and the language picker support Chinese/English; other settings sections, the sidebar, and some auxiliary panels remain Chinese-first.
- **Plugins are managed locally**: install from directory/zip, enable/disable, uninstall; **no marketplace, dependency resolution, signature verification, or auto-update**; every install requires trust confirmation (`trusted=true`); plugins outside the `security.plugin_trust` allowlist get `403 plugin_untrusted` on install/enable (uninstall is not blocked); plugin Hooks can run arbitrary commands and MCP entries can start arbitrary processes, so install only from trusted sources; plugins are not exported in backups; changes take effect after config reload or restart.
- **IM bots support text only**: no images/files/buttons or other rich media; covers generic webhooks and basic Feishu, WeCom, and OneBot message callbacks, not every platform event type; messages within a channel are processed serially with **no durable queue or retry**; outbound webhooks do not use the app `proxy`; **without the official security fields only the shared token is checked**; interactive approvals are auto-denied on the bot path; for public callbacks configure official verification/decryption and TLS/reverse proxy.
- **Auto-update uses the system proxy**: the Electron updater ignores the in-app `proxy` setting; updates are only checked and prompted, download and install need manual confirmation; changing the proxy may take effect on the next request or after a restart.
- **App proxy is HTTP only**: `enabled` / `host` / `port` / `no_proxy`; no proxy authentication (username/password), no SOCKS or HTTPS proxy types.
- **Answer quality and formatting depend on the model**; context windows inferred from model names may lag vendor updates — set `context_window` explicitly.
- **Backups are size-limited**: export/import capped at 128 MiB; when they include attachments and config (with API keys), store them carefully (encrypted export reduces the risk); changes take effect after reload/restart; the plugin directory is not in the backup whitelist; a forgotten encryption password cannot be recovered.
- **The audit log is local JSONL**: no tamper protection and no remote reporting; one file rotates to `audit.log.1` at 10 MiB (only one history file is kept; `GET /audit` reads the current `audit.log` only); `GET /audit` requires the Bearer token; rate limiting is in-process — bot webhooks default to 60/60s, and non-bot API limiting is off by default (`security.rate_limit_requests` enables it).
- **Terminal features need a desktop session**: restricted environments without a console cannot create a ConPTY (`TerminalSmokeTest` skips automatically).
- **Some security software blocks `%TEMP%` writes**: mitigated with `-Djava.io.tmpdir=<userData>\tmp`; use `启动-mewcode.cmd` for the portable build.
- **Pure browser Web mode cannot write `config.yaml` from Settings**: edit the config file directly for provider changes (the desktop app writes and hot-reloads on save).
- **The local service has no user system**: the token is full access; do not share it and do not expose `--remote` to the internet without TLS/access control; there is no token rotation/revocation API (to change the token, restart the remote service and reopen the URL with the new token).

---

## Contributing

All contributions are welcome: bug reports, feature requests, doc fixes, extra tests, and code PRs.

- Read [`CONTRIBUTING.md`](CONTRIBUTING.md) first: environment, build/test commands, code style, commit messages, PR flow, and DCO/CLA status (none required currently; MIT license).
- Participation implies agreement with [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) (Contributor Covenant 2.1).
- Issues: use the [Bug report](.github/ISSUE_TEMPLATE/bug_report.yml) / [Feature request](.github/ISSUE_TEMPLATE/feature_request.yml) templates; redact logs and configuration before posting, and check "Known Limitations" first.
- PRs: fill in the [PR template](.github/PULL_REQUEST_TEMPLATE.md) with verification commands/results, UI screenshots (if any), and security/compatibility checks.
- Security vulnerabilities: **do not** open a public issue; report privately via [GitHub Security Advisories](https://github.com/naxietian/Mewcode-ev-/security/advisories/new) (see [`SECURITY.md`](SECURITY.md)).
- Maintainer: [@naxietian](https://github.com/naxietian) (solo maintainer; all changes and releases are reviewed by them).

---

## License

[MIT](LICENSE) © 2026 naxietian

---

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=naxietian/Mewcode-ev-&type=Date)](https://star-history.com/#naxietian/Mewcode-ev-&Date)

> The chart is generated by third-party [star-history.com](https://star-history.com) from the repository's public star data; it is visible only while the repository is public.
