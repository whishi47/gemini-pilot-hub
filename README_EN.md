<div align="center">

<img src="./assets/logo-gemini-pilot.png" width="128" height="128" alt="Gemini Pilot Hub colorful G logo" />

# Gemini Pilot Hub

**Give Your Gemini Another Agent and Turn It into Your Second Antigravity**

*Gemini Pilot Hub is a local-first MCP orchestration hub that connects Gemini across web, desktop, and mobile, giving it the hands and feet to read, edit, and write code while automating development workflows.*

<p>
  <a href="https://github.com/whishi47/gemini-pilot-hub/releases"><img src="https://img.shields.io/badge/version-v2.0.0-2563eb?style=flat-square" alt="Version v2.0.0" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0--only-16a34a?style=flat-square" alt="License AGPL-3.0-only" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20.0.0-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node >= 20" />
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-0ea5e9?style=flat-square" alt="Cross Platform" />
  <img src="https://img.shields.io/badge/MCP%20Tools-54%20Built--in-6366f1?style=flat-square" alt="54 MCP Tools" />
</p>

<p>
  <a href="./README.md">简体中文</a> | <strong>English</strong>
</p>

<p>
  <a href="#how-it-works-end-to-end-layered-architecture--multi-agent-orchestration">Architecture</a> ·
  <a href="#quick-start-3-minutes">Quick Start</a> ·
  <a href="#complete-54-built-in-tools-reference">54 Tools Reference</a> ·
  <a href="#windows-top-docked-quota-hud--atomic-account-switcher-hudwidgetpy">Quota HUD</a> ·
  <a href="#dual-authentication-secretpath--oauth-21--one-time-pin">OAuth 2.1</a> ·
  <a href="./CHANGELOG.md">Changelog</a> ·
  <a href="./SECURITY.md">Security</a>
</p>

</div>

---

## Overview: What Problem Does It Solve?

When chatting with cloud AI in a browser or desktop app, the model is sandboxed away from your machine—it cannot read or edit local repositories, run builds or diagnostics, inspect live Chrome DevTools logs, or coordinate other local CLI coding agents you already have installed.

**Gemini Pilot Hub (v2.0.0)** runs a modular ESM **Streamable HTTP / stdio MCP Server** locally on your machine, paired with a **Windows Desktop Ops Panel** and a cross-platform quota panel for iOS, Linux, and desktop browsers:

- **Full-Stack Local Engineering**: Ships with **54 built-in tools** carrying standard MCP `toolAnnotations`, covering streaming large-file reads, BOM/CRLF-preserving fuzzy edits, max-min fair-quota batch queries, shell-free Node/Python execution, non-interactive Git, dual browser automation, Windows UIA control, and offline OCR/template matching.
- **Multi-Agent Async Orchestrator**: Coordinates local CLI agents you explicitly enable via `dispatch_agent` (Codex, Claude Code, WorkBuddy, Antigravity, Gemini CLI, Cline, OpenCode, Aider, DSH, or any custom CLI), with concurrent task waiting (`any`/`all`), incremental log offsets, and shared `MEMORY.md` context.
- **Zero Extra Admin UI Port**: The quota panel reuses the authenticated MCP HTTP entry without opening another listener. Management remains available through CLI, 2-second hot-reloading `core/config.json`, and the auto-generated desktop shortcut **`Gemini Pilot Hub.cmd`**.
- **Runaway Protection + Multi-Platform Quota Visibility**: Built-in 5-minute sliding-window `rate-guard` with local recovery checkpoints. iOS, Linux, and desktop browsers can open the protected quota panel to inspect cached quotas, error logs, image download confirmation, local-write confirmation, and SHA-256 receipts. Windows retains the `hud/widget.py` companion for desktop docking and account switching.
- **Antigravity 额度不够用怎么办？把Gemini官方的额度利用起来，发挥订阅套餐的最大优势。**

### Supported Clients

| Client | Transport | Support | Notes |
| :--- | :--- | :---: | :--- |
| **Gemini Web** (`gemini.google.com`) | Streamable HTTP (Public HTTPS) | ✅ Full | Connect via Custom Apps using `SecretPath` or `OAuth 2.1 + PIN` |
| **Gemini Desktop** (Windows) | Streamable HTTP (Public HTTPS) | ✅ Full | Pairs with `hud/widget.py` top-docked quota bar & atomic switcher |
| **Mobile Gemini** | Existing Threads / Mobile Web | ✅ Supported | Threads started on desktop keep working in the mobile app; open `gemini.google.com` in a mobile browser to start new MCP threads |
| **iOS / Linux quota panel** | Authenticated HTTPS `/mcp-<32-hex>/quota` or OAuth `/quota-panel` | ✅ Supported | Safari, Linux browsers, and HTTPS-capable clients can inspect quotas, error logs, image download confirmation, and SHA-256 receipts |
| **Claude Desktop / Cursor / VS Code / Windsurf** | Standard `--stdio` | ✅ Full | Zero tunnel required; spawn `node core/mcp-server.mjs --stdio` locally |

---

## How It Works: End-to-End Layered Architecture & Multi-Agent Orchestration

### 1. Five-Layer Architecture Overview (End-to-End)

<p align="center">
  <img src="./assets/architecture-layers-en.svg" alt="Gemini Pilot Hub Five-Layer End-to-End Architecture" width="100%" />
</p>

In short, **Gemini Pilot Hub** bridges **"Cloud / IDE Orchestrator Clients ⇄ Local Security Gateway ⇄ Local Execution Engines & Multi-Agent Fleet"**:

- **Upstream Client End (The Brain)**: Either cloud-hosted **Gemini Web / Desktop / Mobile** (via public HTTPS Streamable HTTP) or local **Claude Desktop / Cursor / VS Code / Windsurf** (via zero-latency `--stdio` pipes).
- **Local Hub Core (Running on Your Machine)**: `core/daemon.mjs` supervises the local MCP HTTP server (`127.0.0.1:28790` by default), the public tunnel, and optionally `hud/widget.py`, with **zero extra admin ports**.
- **Downstream Execution End (Hands & Sub-Agents)**: Directly drives local files, PowerShell/Bash, Git, Chrome (DevTools & CUA), Windows UIA / offline WinRT OCR / template matching—and simultaneously dispatches heavy sub-tasks to other local CLI agents (**Codex, Claude Code, WorkBuddy, Antigravity, Gemini CLI, Cline, OpenCode, Aider**, or any custom CLI).

### 2. Layer-by-Layer Implementation Breakdown

| Layer | Responsibility | Source Modules | Key Implementation Details |
| :--- | :--- | :--- | :--- |
| **Layer 1: Client Terminals** | User enters natural-language tasks; orchestrator plans and invokes MCP tools | Gemini Web / Desktop / Mobile · Cursor · Claude Desktop | Standard **Model Context Protocol (MCP)** with `readOnlyHint` / `destructiveHint` annotations on all 54 tools |
| **Layer 2: Transport & Tunnel** | Bridges public HTTPS or local process pipes to the local hub | `core/daemon-tunnel.mjs`, `core/daemon.mjs` | Supports **Tailscale Funnel (`*.ts.net`)**, **Cloudflare Named/Quick Tunnel**, local HTTP, and `--stdio`; isolates proxy env vars (explicit override via `tunnelProxy`) |
| **Layer 3: Gateway, Auth & Governance** | Blocks unauthorized requests, enforces path boundaries, prevents runaway loops | `core/server/http-entry.mjs`, `core/oauth2.mjs`, `core/security.mjs`, `core/rate-guard.mjs`, `core/server/config-store.mjs` | 1) **Dual Auth**: constant-time `SecretPath` with IP rate-limiting, or strict **OAuth 2.1 + PKCE S256 + persistent one-time PIN + refresh-token replay protection**;<br/>2) **PathPolicy & Secret Shield**: enforces `allowedRoots` via `realpathSync`, blocks sensitive files, masks secrets in all outputs;<br/>3) **5-Min Rate Guard**: soft warnings & hard circuit breaker;<br/>4) **2s Hot Reload** of `config.json` |
| **Layer 4: Modular Tool Core** | Registers and executes 54 local tools across 7 default groups | `core/tools/*.mjs`, `core/tools/tool-groups.mjs`, `core/runtime/*.mjs`, `core/bridge-stdio.mjs`, `core/win32-*.ps1` | Unified declarative `defineTool` wrapper, streaming large-file reads, BOM/CRLF-preserving edits, fair-quota batch engine, `StdioMcpBridge` for DevTools/CUA, offline WinRT OCR & inline C# NCC matcher |
| **Layer 5: Multi-Agent Orchestration** | Concurrently dispatches external CLI agents, manages process trees & shared memory | `core/server/agent-dispatch.mjs`, `core/server/task-registry.mjs`, `core/server/process-utils.mjs`, `core/runtime/memory-vision.mjs` | `TaskRegistry` manages async subprocesses, `stdoutOffset`/`stderrOffset` incremental logs, `taskkill /T` timeout process-tree reaping, and shared `MEMORY.md` |
| **Cross-Platform Quota Panel** | Displays cached quotas and call-replay evidence on iOS, Linux, and desktop browsers | `core/runtime/quota-panel.mjs`, `core/server/http-entry.mjs` | Reuses the authenticated MCP HTTP entry without another port, showing local quota cache, error logs, image download confirmation, local-write confirmation, and SHA-256 |
| **Windows Companion Suite** | Displays real quota and provides isolated atomic account switching | `hud/widget.py` | Standalone PyQt6 top-docked HUD polling `gemini.google.com/usage` via system Edge (`channel="msedge"`) and swapping `%APPDATA%\Gemini-Pilot-Vault` atomically |

### 3. End-to-End Request Flow & Multi-Agent Collaboration

<p align="center">
  <img src="./assets/multi-agent-flow-en.svg" alt="Gemini Pilot Hub End-to-End Request Flow and Multi-Agent Orchestration" width="100%" />
</p>

A typical **"Gemini Orchestrator + Parallel Multi-Agent Execution"** round works in 5 steps:

1. **Step 01 (Ingress)**: You give a complex goal in Gemini Web/Desktop (e.g., *"Refactor the backend module, add unit tests, and inspect frontend console errors"*). The model sends MCP `tools/call` requests over HTTPS or stdio.
2. **Step 02 (Security & Gate Check)**: Requests pass `OAuth 2.1 / SecretPath` auth, `PathPolicy` verifies the workspace lies inside `allowedRoots`, and `rate-guard` records 5-minute window load.
3. **Step 03 (Routing & Task Pool)**: `core/tools/index.mjs` dispatches the tool. Long-running builds or CLI agents are registered in `TaskRegistry` with a `taskId` immediately so public HTTP calls never time out.
4. **Step 04 (Parallel Multi-Agent Dispatch + Local Tools)**:
   - The orchestrator can invoke `dispatch_agent(action="run", ...)` **concurrently in one turn**: sending code refactoring to **Codex**, architecture review to **Claude Code**, custom automation to **WorkBuddy**, or docs/analysis to **Antigravity / Gemini CLI**;
   - Simultaneously, it can inspect Chrome console logs via `browser_devtools`, wait for all agents via `wait_task(taskIds=[...], waitMode="all")`, read incremental progress with `stdoutOffset`, and share context via `local_memory`;
   - Any stalled agent exceeding its timeout has its entire child process tree terminated automatically.
5. **Step 05 (Sanitized Response)**: Every payload passes through **Secret Shield** (masking API keys, Bearer tokens, passwords, and private keys) before leaving your machine; oversized logs spill safely to `tmp_captures/spills/` while returning a compact JSON-RPC result.

<details>
<summary><strong>Expand plain-text Mermaid overview (fallback diagram)</strong></summary>

```mermaid
flowchart LR
    Client["L1 Client Terminals<br/>(Gemini Web/Desktop · Mobile · IDE stdio)"]
    Tunnel["L2 Transport & Tunnel<br/>(Tailscale Funnel · Cloudflare · stdio)"]
    Gateway["L3 Gateway & Governance<br/>(HTTP/stdio · OAuth 2.1/PIN · PathPolicy · rate-guard)"]
    Tools["L4 54 Modular Tools<br/>(File/Batch · Shell/Git · DevTools/CUA · UIA/OCR)"]
    Agents["L5 Multi-Agent Fleet<br/>(Codex · Claude Code · WorkBuddy · Antigravity · Gemini CLI)"]
    HUD["Windows Companion<br/>(hud/widget.py Quota HUD & Atomic Vault Switcher)"]

    Client --> Tunnel --> Gateway --> Tools --> Agents
    HUD -. "250ms Top Docking & Vault Swap" .-> Client
```

</details>

---

## Core Capabilities

### 1. Code Engineering, Fair-Quota Batch Engine & Git
- **One-Shot Project Bootstrap (`project_bootstrap`)**: Aggregates top-level tree, Git status/commits, `package.json` scripts, `README.md`/`AGENTS.md` excerpts, and relevant `MEMORY.md` notes in a single call.
- **Max-Min Fair-Quota Batching (`batch_read` / `batch_outline` / `batch_search`)**: Dynamically allocates character budgets (default `12,000`) so one large file never starves later items.
- **Lossless Editing & Atomic Rollback (`edit_file` / `batch_edit` / `fs_manage`)**: Preserves `UTF-8 BOM` and `CRLF`/`LF` line endings, supports unique indentation-tolerant fuzzy matching, creates automatic backups restorable via `fs_manage(action="restore_backup")`, validates `batch_edit` in memory before writing (with optional post-edit `verify` command), and moves deletions to a trash folder by default.
- **Safe Large Files & Fast Search (`read_file` / `find_files` / `grep_search` / `code_outline`)**: Automatically streams files over `10MB` to prevent OOM; `grep_search` accelerates with `ripgrep (rg)` when installed and falls back cleanly to pure Node.js.
- **Non-Interactive Git (`git_inspect` / `git_action`)**: Forces `GIT_TERMINAL_PROMPT=0` so background tasks never hang on credential prompts.

### 2. Native Scripts, UTF-8 Shell, Process Control & Multi-Agent Dispatch
- **Shell-Free Script Runner (`run_script`)**: Runs Node.js (`.cjs`/`.mjs`) and Python via temporary UTF-8 files, eliminating Windows PowerShell quote-stripping and encoding bugs.
- **UTF-16LE Shell & Concurrent Checks (`run_shell` / `run_checks` / `project_diagnostics`)**: Uses `-EncodedCommand` on Windows (auto-falling back to UTF-8 BOM temp script for long commands), spills oversized output to `tmp_captures/spills/`, and terminates full process trees on timeout.
- **Pluggable Multi-Agent Dispatcher (`dispatch_agent` / `dispatch_antigravity` / `dispatch_gemini_cli`)**: Supports `list`, `run`, `list_skills`, and `read_skill` (`SKILL.md`). All agents are **opt-in (disabled by default)**.
- **Task Lifecycle Control (`wait_task` / `get_task_status` / `list_tasks` / `cancel_task`)**: Supports stdin injection (`sendInput`), incremental offsets (`stdoutOffset`/`stderrOffset`), multi-task fan-in (`any`|`all`), and process-tree cancellation.

### 3. Dual-Stack Browser Automation
- **`browser_devtools`**: Bridges all 33 actions of `chrome-devtools-mcp`, auto-attaching to `127.0.0.1:9222` or launching an isolated Chrome profile (`~/.cache/gemini-pilot-hub-chrome`) with lock-conflict fallback.
- **`browser_cua`**: Bridges `cua-driver 0.73.1+` to interact with your existing logged-in browser profile (navigation, clicks, forms, dialogs, downloads, file uploads).

### 4. Windows Desktop Automation & 3 Vision Engines
- **Window & UIA Control (12 Tools)**: Window enumeration, UIA accessibility tree with `element_token` handles, background clicks with foreground fallback, smooth drags, text typing (`literal`), hotkeys, scrolling, clipboard (text/image/file), and 32-step batched gestures (`desktop_run_steps`).
- **3 Visual Locators (3 Tools)**:
  - `desktop_ocr_find`: Native offline Windows **WinRT OCR** (Chinese + English, `a|b` OR queries) returning exact `(cx, cy)` pixel coordinates with optional immediate click.
  - `desktop_find_image`: Inline C# (`.NET System.Drawing`) coarse-to-fine multi-scale **NCC template matching** with zero Python/OpenCV dependency.
  - `vision_inspect`: Local vision model inspection with optional `crop` region auto-mapped back to full coordinates; passes API keys securely via temp `curl -K`.

---

## Client permissions and tool groups

The default catalog contains 54 tools. Limit `allowedRoots` in `core/config.json` before choosing a profile. Use `readonly` for review and `standard` for file edits and image saves. Reserve the default `power` profile for trusted clients that need local command execution. Unknown profiles fall back to read-only access. Set `pauseWrites: true` to reject new mutations and execution requests with `WRITES_PAUSED` in MCP and HTTP 423 in REST.

| Group | Count | Purpose |
| --- | ---: | --- |
| `core` | 18 | Files, images, batches, search, inspection, pipelines and load management |
| `git` | 2 | Repository queries and changes |
| `exec` | 6 | Commands, scripts, checks, processes and terminals |
| `agents` | 9 | Agent dispatch, conversations and background tasks |
| `memory` | 1 | Client memory and explicit handoff |
| `desktop` | 15 | Desktop automation and vision |
| `browser` | 3 | Browser controls and human assistance |
| `mcp_hub` | 1 | Optional external stdio aggregation, disabled by default |

An empty `enabledToolGroups` array leaves groups unrestricted. Key `clientPaths` by independent random paths. Give each entry a unique `clientId` and `bearerToken`, a `securityProfile` and an `enabledToolGroups` list. Clients can only narrow global permissions. `local_memory` and `project_bootstrap` use private client memory. Explicitly set `scope: "handoff"` in the memory tool to exchange handoff notes.

### Common workflows

- `run_pipeline` accepts 1–15 `steps` with `tool`, `arguments` and an optional `id`. Use `{{steps.read.text}}` for the result of a step named `read`. Each step runs through policy checks. One invocation counts toward the call limit and all writes count toward the byte limit. The pipeline stops on error by default. Set `returnAllSteps` and `maxOutputChars` to control the response.
- Use `start`, `send`, `read` and `close` in `terminal_session`. Keep the returned `sessionId` and resume at `nextOffset`. Use `expectRegex` to await a prompt. Check `cleanupConfirmed` after a timeout.
- `system_inspect` supports `overview`, `disk`, `directory`, `file_stat`, `toolchain`, `processes`, `ports` and `scheduled_tasks`. Run `npm run doctor` to check local prerequisites.
- Supply `expectedSha256` to `edit_file` or each `batch_edit` entry. Single-file `verify: true` reads back the result. Batch `verify.command` requires execution privileges. Failed batch verification rolls back by default unless another writer changed the files. Review `fs_manage` with `list_checkpoints` before using `restore_checkpoint` with a `checkpointId`.
- `browser_ask_user` requests manual sign-in. Stdio suppresses desktop notifications. Set `desktopNotifications: false` to disable them over HTTP.

### Optional integrations

Set `openapiEnabled: true` for `GET <authorizedBase>/openapi.json` and `POST <authorizedBase>/rest/<toolName>` on the existing port. Send a JSON object of tool arguments. Use the legacy secret path, OAuth `/mcp` or the client path as the base. Requests carrying Origin require an exact match in `allowedOrigins`. The quota panel remains at `/quota` under that base. Independent clients require `quotaPanelEnabled: true`. OAuth grants can be revoked with `POST /oauth/revoke`.

For external tools, enable `mcpHub.enabled` and configure trusted `command` and `args` entries in `mcpHub.servers` or point `mcpHub.configFiles` at trusted files containing `mcpServers`. The optional `mcp_hub` tool supports `catalog`, `tools`, `call` and `reconnect`, bringing the unrestricted count to 55. Keep these launch settings outside untrusted writable project directories.

## Complete 54 Built-in Tools Reference

> All 54 tools declare standard MCP `toolAnnotations` (19 read-only tools marked `readOnlyHint: true`, state-mutating tools marked `destructiveHint: true`).

| Domain | Tool Name | Capability | Typical Use Case |
| :--- | :--- | :--- | :--- |
| **Orchestration** | `run_pipeline` | Run ordered steps and reference earlier results | Read context before edits |
| | `terminal_session` | Keep a PowerShell, Bash, Python or Node session | Interactive debugging |
| | `system_inspect` | Query fixed system information | Inspect tools, processes and ports |
| **Assistance** | `browser_ask_user` | Request human login or verification | Wait for user confirmation |
| **Rate Guard (2)** | `load_guard_status` | Returns 5-min sliding-window local telemetry & state (`NORMAL`/`WARN`/`COMPACT_REQUIRED`) | Check local load mid-session |
| | `load_guard_recover` | Saves local checkpoint (`context_checkpoints/`) and resets local guard window | Recover cleanly after hard gate pause |
| **Files & Search (9)** | `list_dir` | Lists directory entries while skipping build/cache dirs | Quick directory inspection |
| | `read_file` | Reads line ranges (streams files `>10MB` safely without OOM) | Inspect source, logs, or configs |
| | `write_file` | Creates/overwrites/appends UTF-8 files with SHA-256 receipt & 60s duplicate-append guard | Create code, scripts, or docs |
| | `edit_file` | Substring replacement preserving BOM & CRLF/LF, unique fuzzy match, auto-backup & `dryRun` | Precision bug fixes & refactors |
| | `fs_manage` | Safe `mkdir`/`copy`/`move`/`delete` (trash by default)/`restore_backup` | Organize files or undo edits |
| | `save_image_asset` | Saves and validates image assets from local files, Data URLs, or safe public URLs | Persist generated images or visual project assets |
| | `find_files` | Recursive wildcard file finder ignoring `node_modules`/`.git`/`build` | Locate files across repo |
| | `grep_search` | Text/regex search (`rg` accelerated with Node fallback), `contextLines` & `filesOnly` | Trace symbols and references |
| | `code_outline` | Extracts classes, functions, methods, headings & JSON keys with line numbers | Survey large files cheaply |
| **Batch & Snapshot (5)** | `batch_read` | Reads up to 10 files/ranges in one round-trip with fair-quota allocation | Cross-file context gathering |
| | `batch_edit` | Atomic multi-file exact edits validated in memory + optional post-edit `verify` command | Synchronized cross-module edits |
| | `batch_outline` | Structural outlines across up to 40 files in one call | Map large codebases quickly |
| | `batch_search` | Up to 10 read-only `grep`/`find`/`git` queries in one round-trip | Multi-keyword exploration |
| | `project_bootstrap` | One-shot repo tree, Git state, scripts, docs excerpts & `MEMORY.md` | First-turn repo onboarding |
| **Git (2)** | `git_inspect` | Read-only `status` / `diff_stat` / `diff` / `log` | Review workspace diffs & history |
| | `git_action` | Non-interactive `add` / `commit` / `push` / `pull` / `stash` / `checkout` / `branch` | Safe Git write operations |
| **Exec & Diagnostics (5)** | `run_shell` | UTF-16LE PowerShell (Win) / bash (Unix), sync or async, timeout tree kill | Run builds & system checks |
| | `run_script` | Runs Node.js (CJS/ESM) or Python via UTF-8 temp file without shell quoting issues | Data processing & verification |
| | `run_checks` | Runs up to 6 verification commands concurrently with compact pass/fail summary | Parallel syntax/test checks |
| | `project_diagnostics` | Auto-runs `tsc --noEmit`, `eslint`, or `node --check` | Static health check after edits |
| | `manage_process` | `list_ports`, WMI `start_detached`, `stop_pid`, `safe_cleanup` | Manage local daemons & ports |
| **Agents, Tasks & Memory (10)** | `dispatch_agent` | `list` / `run` opt-in CLI agents (8 presets + custom) & `list_skills` / `read_skill` | Delegate tasks to Codex/Claude/WorkBuddy |
| | `dispatch_antigravity` | Async `agy.exe` runner with `--effort` conflict resolution & sandbox fallback | Heavy local automation |
| | `dispatch_gemini_cli` | Async `@google/gemini-cli` runner supporting OAuth/API Key & `.cmd` shim unwrap | Docs & independent drafts |
| | `wait_task` | Waits for 1 or multiple (`any`/`all`) async tasks with incremental offsets & `sendInput` | Await parallel agent/build runs |
| | `get_task_status` | Reads live task status & incremental stdout/stderr | Monitor background tasks |
| | `list_tasks` | Lists recent tasks newest-first with `status` / `prefix` / `limit` filters | Overview of async jobs |
| | `cancel_task` | Terminates a running task and its entire child process tree | Stop hung or runaway jobs |
| | `local_memory` | Bounded read/search/append for shared `MEMORY.md` + `MEMORY.gemini.md` | Cross-agent project memory |
| | `list_antigravity_conversations` | Lists recent local Antigravity conversation IDs and timestamps | Browse prior sessions |
| | `read_conversation_transcript` | Tails latest entries from an Antigravity transcript | Resume interrupted context |
| **Browser (2)** | `browser_devtools` | 33 `chrome-devtools-mcp` actions (DOM/JS/Console/Network/Trace/Lighthouse) | Deep frontend debugging |
| | `browser_cua` | `cua-driver` human-like control over existing browser profiles | Authenticated web workflows |
| **Desktop & Vision (15)** | `desktop_list_windows` | Lists top-level windows (`pid`, `window_id`, title, bounds) | Locate target app window |
| | `desktop_get_window_state` | Reads Windows UIA tree (`element_token`) & optional screenshot | Inspect desktop UI controls |
| | `desktop_get_desktop_state` | Captures full primary desktop screenshot | Global desktop vision |
| | `desktop_bring_to_front` | Activates and focuses a target window | Switch active window |
| | `desktop_click` | Clicks by `element_token` or pixel `(x, y)` (background first, foreground fallback) | Click desktop controls |
| | `desktop_type_text` | Types text into UIA element, coordinates, or foreground app (`literal` supported) | Form input & typing |
| | `desktop_hotkey` | Sends single key or hotkey combos (`ctrl+c`, `alt+f4`) | Trigger shortcuts |
| | `desktop_scroll` | Scrolls up/down/left/right in a window or desktop point | Navigate long lists |
| | `desktop_drag` | Press-drag-release gesture from `(from_x, from_y)` to `(to_x, to_y)` | Sliders, canvas, drag-and-drop |
| | `desktop_clipboard` | Reads/writes Windows clipboard (plain text, image path, or file path) | Transfer text/assets |
| | `desktop_run_steps` | Executes up to 32 GUI actions in one round-trip with optional end observation | Low-latency UI macros |
| | `desktop_window_control` | Extended `cua-driver` ops (resize, launch/kill app, menus, zoom, record/replay) | Fine-grained window control |
| | `desktop_ocr_find` | Offline Windows WinRT OCR (ZH + EN) returning `(cx, cy)` & optional click | Find text buttons without UIA |
| | `desktop_find_image` | Inline C# multi-scale NCC template matching (zero OpenCV) & optional click | Locate icons & custom buttons |
| | `vision_inspect` | Local vision model analysis with `crop` auto-offset & optional click | Complex graphics / game UI |

---

## 5-Minute Local Rate Guard & Checkpoint Recovery

To keep long tool loops from overwhelming clients, `core/rate-guard.mjs` tracks a local **5-minute sliding window** (`localOnly: true`; it is local telemetry, not Gemini's real cloud token quota):

| Level | Default Thresholds (`core/config.json -> loadGuard`) | Behavior |
| :--- | :--- | :--- |
| **`WARN`** | Calls ≥ `12`, input ≥ `96,000` chars, output ≥ `80,000` chars, write ≥ `48,000` bytes, or duration ≥ `45s` | Executes normally and appends a soft checkpoint reminder |
| **`COMPACT_REQUIRED`** | Calls ≥ `16`, input ≥ `160,000` chars, output ≥ `110,000` chars, write ≥ `96,000` bytes, or duration ≥ `600s` | Blocks further context-expanding tools; allows only `load_guard_status` & `load_guard_recover` |

Call `load_guard_recover(action="checkpoint_and_reset", summary="...")` to save a recovery checkpoint under `context_checkpoints/` and reset the local window without altering cloud chat history.

---

## Quick Start (3 Minutes)

### Prerequisites

- **Required**: [Node.js 20+](https://nodejs.org/) (Windows / macOS / Linux)
- **Public Tunnel (for remote Gemini Web/Desktop, choose one)**:
  - [Tailscale](https://tailscale.com/) (Recommended: free permanent `*.ts.net` HTTPS via `--tailscale`)
  - Or `cloudflared` (in `core/bin/cloudflared.exe` or `PATH`, for Quick or Named Tunnels)
- **Optional**:
  - **Python 3.10+**: only for the Windows Quota HUD (`hud/widget.py`) or `run_script(runtime="python")`
  - **`cua-driver 0.73.1+`**: only for Windows desktop GUI / `browser_cua`
  - **`GEMINI_API_KEY`**: only for `vision_inspect` or API-key mode in `dispatch_gemini_cli`

---

### Option 1: Windows One-Click Setup (Auto-Creates Desktop Ops `.cmd`)

```powershell
git clone https://github.com/whishi47/gemini-pilot-hub.git
cd gemini-pilot-hub

# Installs dependencies, generates strong-random core/config.json, scans local CLI agents,
# and creates "Gemini Pilot Hub.cmd" on your Desktop automatically
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup.ps1 -AllowedRoots @("D:\projects")

# Optional: register interactive logon autostart task (GeminiPilotDaemon)
# powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup.ps1 -AllowedRoots @("D:\projects") -RegisterTask

# Optional: scan and enable detected local agents (e.g. codex, claude)
# powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup.ps1 -ScanAgents -EnableAgents codex,claude

# Optional: skip desktop shortcut creation
# powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup.ps1 -NoDesktopShortcut
```

Start the daemon (pick one mode):

```powershell
node core\daemon.mjs --tailscale   # Free permanent *.ts.net HTTPS (Recommended)
node core\daemon.mjs --quick       # Temporary Cloudflare Quick Tunnel (no account)
node core\daemon.mjs --named       # Custom domain Cloudflare Named Tunnel
node core\daemon.mjs --local       # Localhost only (no public tunnel)
```

Run unit tests & isolated-port end-to-end verification (uses temp port `28990`):

```powershell
npm test
npm run verify
```

---

### Desktop Ops Panel (`Gemini Pilot Hub.cmd`)

Running `scripts\setup.ps1` places **`Gemini Pilot Hub.cmd`** directly on your Desktop (delegating to `ops\panel.cmd`, encoded in GBK + CRLF):

| Option | Action |
| :---: | :--- |
| **`[1]`** | Show `/health` status, current public endpoint URL, and today's log line count |
| **`[2]`** | Safely stop and restart the daemon, polling `/health` until ready |
| **`[3]`** | View today's daemon log (`daemon-YYYY-MM-DD.log`) and error log (`errors-YYYY-MM-DD.log`) |
| **`[4]`** | Print both local and public MCP endpoint URLs (supports `oauth2` & `legacy`) |
| **`[5]`** | Toggle Windows Quota HUD auto-management (`core/config.json -> hudWidget`) |
| **`[6]`** | Print the current OAuth 2.1 one-time approval PIN (`node core/mcp-server.mjs --oauth-pin`) |
| **`[7]`** | Remove Windows scheduled tasks (`GeminiPilotDaemon` / `GeminiPilotWatchdog`) |

---

### Option 2: macOS / Linux Setup

```bash
git clone https://github.com/whishi47/gemini-pilot-hub.git
cd gemini-pilot-hub

bash scripts/setup.sh
bash scripts/start.sh          # Interactive launcher (Tailscale / Cloudflare / Local)
# Or launch directly:
# node core/daemon.mjs --tailscale
# node core/daemon.mjs --local
```

---

### Option 3: Standard `--stdio` (Claude Desktop / Cursor / VS Code)

No tunnel needed—add this entry to your MCP client config:

```json
{
  "mcpServers": {
    "gemini-pilot-hub": {
      "command": "node",
      "args": ["C:/tools/gemini-pilot-hub/core/mcp-server.mjs", "--stdio"],
      "env": {
        "GEMINI_PILOT_DATA_DIR": "C:/tools/gemini-pilot-hub/core"
      }
    }
  }
}
```

---

## Tunnel Configuration

- **Tailscale Funnel (Recommended)**: Sign in to [Tailscale](https://tailscale.com/), enable **MagicDNS** & **Funnel**, and run `node core/daemon.mjs --tailscale`. The MCP URL is saved to `core/current-public-url.txt`, the cross-platform quota panel URL is saved to `core/current-quota-panel-url.txt`, and the public `/health` endpoint is self-checked automatically.
- **Cloudflare Named Tunnel**: Copy `core/tunnel-config.example.yml` to `core/tunnel-config.yml`, configure your Tunnel UUID & hostname, set `"tunnelMode": "cloudflare-named"` and `"publicDomain"` in `core/config.json`, then restart.
- **Proxy Isolation**: `cloudflared` strips ambient `HTTP_PROXY`/`HTTPS_PROXY` by default; if your network requires a proxy to reach Cloudflare, set `"tunnelProxy": "http://127.0.0.1:7897"` in `core/config.json`.

---

## Connecting Gemini Custom Apps & Enabling "Always Allow"

1. Open **Gemini Web (`gemini.google.com`) or Gemini Desktop** → **Settings** → **Apps / Custom apps** → **Add custom app**.
2. Enter your MCP endpoint URL:
   - **Legacy SecretPath (default)**: Copy `https://<domain>/mcp-<32-hex>` from Desktop `Gemini Pilot Hub.cmd` option `[4]` or `core/current-public-url.txt`.
   - **OAuth 2.1**: Enter `https://<domain>/mcp` (leave `Client ID` / `Client Secret` empty for RFC 7591 dynamic registration, then approve with the one-time PIN).
3. **Recommended**: Open **Gemini Pilot Hub** in your Connected Apps list and switch tool confirmation to **Always allow** for uninterrupted multi-step workflows.

---

## Dual Authentication (SecretPath / OAuth 2.1 + One-Time PIN)

Switch via `"authMode"` in `core/config.json`:

1. **`legacy` (Default)**: High-entropy 128-bit `/mcp-<32-hex>` path checked with `crypto.timingSafeEqual` and per-IP 60s rate limiting (`429`). Optionally enable `"requireBearerHeader": true` for dual-factor header checks.
2. **`oauth2` (Strict OAuth 2.1 + PKCE)**:
   - Discovery: `GET /.well-known/oauth-protected-resource` & `GET /.well-known/oauth-authorization-server`
   - Dynamic registration: `POST /oauth/register` (RFC 7591 with redirect allowlist)
   - Authorization: `GET/POST /oauth/authorize` (`S256` PKCE + CSRF + persistent 12-char one-time PIN, 5-attempt lockout)
   - Token & refresh: `POST /oauth/token` (`authorization_code` & `refresh_token` with rotation and replay blocking when `"oauthRotateRefreshTokens": true`)
   - **Inspect current PIN** (persisted in `0600` `oauth-state.json` and auto-rotated after each approval):
     ```powershell
     node core/mcp-server.mjs --oauth-pin
     ```

---

## Windows Top-Docked Quota HUD & Atomic Account Switcher (`hud/widget.py`)

> Windows-only optional companion. The core Node.js MCP server has zero Python dependency.

- **High-DPI Top Docking**: Tracks `Gemini.exe` DWM visible bounds every 250ms, centering a single-layer glass bar above the title bar with compact collapse mode and right-click docking/always-on-top toggle.
- **Real Quota Sync**: Uses Playwright with your built-in **Microsoft Edge (`channel="msedge"`)** to poll `gemini.google.com/usage` headlessly for real 5h/7d remaining quotas and reset timers—**no extra Chromium download required**.
- **Atomic Same-Volume Account Switcher**: Manages multiple accounts in `%APPDATA%\Gemini-Pilot-Vault`, swapping `Gemini` app data atomically on the same drive in milliseconds and relaunching the desktop client.

```powershell
# 1. Install minimal Python dependencies (PyQt6, pywin32, playwright)
pip install -r hud/requirements.txt

# 2. Run standalone
python hud/widget.py

# 3. Or let core/daemon.mjs launch it silently via pythonw.exe:
#    Double-click Desktop "Gemini Pilot Hub.cmd" -> [5] Enable hudWidget -> [2] Restart
```

---

## Multi-Agent Orchestration & Local Skills (`dispatch_agent`)

`core/server/agent-dispatch.mjs` includes 8 built-in CLI presets (`agy`, `gemini`, `claude`, `codex`, `cline`, `opencode`, `aider`, `dsh`) and supports any custom CLI in `core/config.json -> agents`—for example **WorkBuddy**:

```json
"agents": {
  "workbuddy": {
    "enabled": true,
    "label": "WorkBuddy CLI",
    "command": "workbuddy.exe",
    "args": ["run", "--cwd", "{{cwd}}", "{{prompt}}"],
    "modelFlag": "--model",
    "defaultModel": "",
    "timeoutSec": 300
  }
}
```

- Run `scripts\setup.ps1 -ScanAgents` to detect installed CLIs, and `-EnableAgents codex,claude` to authorize them.
- `dispatch_agent(action="list_skills")` automatically discovers `SKILL.md` files under `~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills`, `~/.gemini/skills`, `~/.dsh/skills`, and custom `skillDirs`.

---

## Security & Compliance

1. **Path Boundary & Symlink Protection**: `allowAllPaths: false` by default; `PathPolicy` resolves `realpathSync` to block `..` traversal, symlinks, and Windows junctions.
2. **Sensitive File Blacklist**: Blocks access to `config.json`, `oauth-state.json`, `hud-accounts.json`, `usage-profiles/`, `Gemini-Pilot-Vault/`, `.ssh/`, `.aws/`, and browser credential databases.
3. **Secret Shield & Audit Trail**: Masks sensitive tokens in all tool responses, logs sanitized JSONL audit entries, and tracks request IDs, download status, local-write status, and SHA-256 receipts.
4. **No Extra Web Admin Port**: The quota panel reuses the authenticated MCP HTTP entry.
5. **Intended Use**: Built strictly for **personal local development** over official MCP, unmodified local CLIs, and user-owned API keys—no client reverse engineering, no credential forwarding, and no multi-user proxy hosting.

---

## Testing & Verification

```powershell
npm run check
npm test
npm run verify
npm run doctor
```

---

## Changelog

The current release candidate is **v2.0.0**. See [`CHANGELOG.md`](./CHANGELOG.md) for the complete record.

---

## License

Licensed under [GNU AGPL-3.0-only](./LICENSE). Any modified distribution or network service built upon modified versions must disclose corresponding source code under AGPL-3.0.
