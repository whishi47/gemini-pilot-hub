<div align="center">

<img src="./assets/logo.svg" width="96" height="96" alt="Gemini Pilot Hub logo" />

# Gemini Pilot Hub

**Connect Gemini to local tools**

An open-source MCP server for editing code, running tests, debugging your browser, and coordinating local agents from a Gemini chat.

<p>
  <a href="./CHANGELOG.md"><img src="https://img.shields.io/badge/version-v1.3.1-2563eb?style=flat-square" alt="Version v1.3.1" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0--only-16a34a?style=flat-square" alt="License AGPL-3.0-only" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20.0.0-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node >= 20" />
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-0ea5e9?style=flat-square" alt="Cross Platform" />
  <img src="https://img.shields.io/badge/MCP%20Tools-54%20Built--in-6366f1?style=flat-square" alt="54 MCP Tools" />
</p>

<p>
  <a href="./README.md">简体中文</a> | <strong>English</strong>
</p>

<p>
  <a href="#quick-start-3-minutes">Quick Start</a> ·
  <a href="#complete-54-built-in-tools-reference">54 Tools</a> ·
  <a href="#how-it-works-end-to-end-layered-architecture--multi-agent-orchestration">Architecture</a> ·
  <a href="#windows-top-docked-quota-hud--atomic-account-switcher-hudwidgetpy">Quota HUD</a> ·
  <a href="#dual-authentication-secretpath--oauth-21--one-time-pin">OAuth 2.1</a> ·
  <a href="./CHANGELOG.md">Changelog</a> ·
  <a href="./SECURITY.md">Security</a>
</p>

</div>

---

## Try a code review

[Connect your client](#quick-start-3-minutes), choose a Git repository with unstaged changes, and try this prompt.

> Review the current Git diff. List the affected modules and recommend tests to run. Include a file path for each recommendation. Leave the files unchanged.

Hub runs on your computer. For this review, the `readonly` profile with the `core` and `git` groups is enough. Gemini can inspect the diff with `git_inspect`, then find relevant tests with `grep_search` and `read_file`.

The default catalog has **54 tools in 7 groups**. [Choose permissions and tools for each client](#client-permissions-and-tool-groups) to allow edits, run tests, or delegate work to local agents. Enabling the optional `mcp_hub` tool connects external stdio servers and brings the total to 55.

### Choose a connection

| Client | Connection | How to start |
| --- | --- | --- |
| Gemini on the web or Windows desktop | Streamable HTTP | Enter the public HTTPS URL in a custom app. Use SecretPath or OAuth 2.1 with a one-time PIN. |
| Gemini on mobile | Existing conversation | Continue a desktop conversation in the mobile app. To start a new conversation with tools, open [Gemini on the web](https://gemini.google.com/) in a mobile browser. |
| Claude Desktop, Cursor, VS Code, or Windsurf | Local stdio | Have the client launch `node core/mcp-server.mjs --stdio`. No public tunnel is needed. |

**Check your quota** on iOS, Linux, or desktop browsers through the authenticated `/mcp-<random-path>/quota` endpoint or OAuth's `/quota-panel`. The panel shows cached quotas, error logs, and image receipts. Windows users can also enable the [desktop quota HUD](#windows-top-docked-quota-hud--atomic-account-switcher-hudwidgetpy).

---

## How It Works: End-to-End Layered Architecture & Multi-Agent Orchestration

### From a conversation to a local tool

Gemini sends requests over HTTPS. Local editors can launch the server over stdio. Hub checks the client's permissions and tool groups. File tools work within the directories listed in `allowedRoots`.

[![Five layers from clients and transport through the gateway to tools and agents](./assets/architecture-layers-en.svg)](./assets/architecture-layers-en.svg)

<details>
<summary>Explore the source code by layer</summary>

| Layer | Responsibility | Entry points |
| --- | --- | --- |
| Client | Send requests and display results | Gemini or a local MCP client |
| Transport | Start the HTTP server and tunnel or connect over stdio | [Server](./core/mcp-server.mjs) · [Tunnel](./core/daemon-tunnel.mjs) |
| Gateway | Authenticate HTTP requests, check permissions, and track load over five minutes | [HTTP](./core/server/http-entry.mjs) · [Permissions](./core/security.mjs) · [Load](./core/rate-guard.mjs) |
| Tools | Register file, Git, command, browser, and desktop tools by group | [Registry](./core/tools/index.mjs) · [Groups](./core/tools/tool-groups.mjs) |
| Tasks | Dispatch local agents and track task status and logs | [Dispatch](./core/server/agent-dispatch.mjs) · [Tasks](./core/server/task-registry.mjs) |

</details>

### Review the same change with two agents

Ask one agent to check API compatibility and the other to look for gaps in test coverage. Install and enable the command-line agents locally, then start the review from a client with execution permission.

[![How Hub dispatches parallel tasks and returns their results](./assets/multi-agent-flow-en.svg)](./assets/multi-agent-flow-en.svg)

1. Call `dispatch_agent` for each review. Describe its scope and keep the returned `taskId`.
2. Check progress with `get_task_status`. Pass `stdoutOffset` and `stderrOffset` to read only new log entries.
3. Pass both task IDs to `wait_task` with `waitMode="all"`, then combine the findings, file paths, and test recommendations.

Each configured client keeps its own memory by default. To share a handoff note across clients, use `local_memory` with `scope: "handoff"`.

<details>
<summary><strong>View the Mermaid diagram</strong></summary>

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
  - `vision_inspect` sends the image or screenshot to the configured vision service, such as the Gemini API. Use `crop` to limit the region and map results back to the original image.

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

Give each `clientPaths` entry a random path, a unique lowercase `clientId` and a separate `bearerToken`. Merge these fields into an existing client entry to let a reviewer list, search and read files in one project. Replace the sample directory with your project path.

```json
{
  "securityProfile": "readonly",
  "allowedRoots": ["D:/projects/review"],
  "enabledToolGroups": ["core"],
  "enabledTools": ["list_dir", "grep_search", "read_file"]
}
```

- Global and client tool lists and groups intersect. Omit `enabledTools` to keep group defaults. An empty `enabledTools` disables every tool, while an empty `enabledToolGroups` leaves groups unrestricted.
- Omit client `allowedRoots` to inherit global roots. An empty array denies file access. Use absolute paths. Files and link targets must satisfy both scopes. Client limits still apply when global `allowAllPaths` is true. Run `npm run doctor` to check the configuration.
- `local_memory` and `project_bootstrap` use private memory for each client path. Select `scope: "handoff"` to share notes. Commands, terminals and external programs run with the host account's permissions. See [Security](./SECURITY.md).

### Common workflows

- `run_pipeline` accepts 1–15 `steps` with `tool`, `arguments` and an optional `id`. Use `{{steps.read.text}}` for the result of a step named `read`. Each step runs through policy checks. One invocation counts toward the call limit and all writes count toward the byte limit. The pipeline stops on error by default. Set `returnAllSteps` and `maxOutputChars` to control the response.
- Pass `summaryOnly: true` to `get_task_status` or `wait_task` for status, timing, exit codes and output character counts. It takes precedence over `raw` and omits logs and new cursors. Request logs later using your original offsets.
- Failed tasks and missing IDs in batch waits stop the pipeline by default. A manual handoff immediately returns `handoffRequired: true` even with `continueOnError`. Submit the remaining steps once the user confirms.
- Use `start`, `send`, `read` and `close` in `terminal_session`. Keep the returned `sessionId` and resume at `nextOffset`. Use `expectRegex` to await a prompt. Check `cleanupConfirmed` after a timeout.
- `system_inspect` supports `overview`, `disk`, `directory`, `file_stat`, `toolchain`, `processes`, `ports` and `scheduled_tasks`. Run `npm run doctor` to check local prerequisites.
- Supply `expectedSha256` to `edit_file` or each `batch_edit` entry. Single-file `verify: true` reads back the result. Batch `verify.command` requires execution privileges. Failed batch verification rolls back by default unless another writer changed the files. Review `fs_manage` with `list_checkpoints` before using `restore_checkpoint` with a `checkpointId`.
- `write_file` and `edit_file` scope idempotency keys to the caller, operation and path. While the receipt remains in the recent cache for up to five minutes, a retry returns the original receipt and preserves subsequent edits. Use a new key for each independent change. Retry lock conflicts with the original key. Read the file again after a digest conflict.
- Hub processes sharing a local data directory coordinate text writes. Other editors do not participate in these locks. Supply `expectedSha256` when editing. Only the creating identity can access file checkpoints and backups. Restore older records without ownership metadata through local stdio.
- Disabling the `memory` group also clears `memoryHits` in `project_bootstrap`. Cancel tasks through the instance that launched them. `NOT_OWNER` indicates a missing control handle and `CLEANUP_FAILED` means cancellation was unconfirmed. Check task status before launching another job.
- `browser_ask_user` requests manual sign-in. Stdio suppresses desktop notifications. Set `desktopNotifications: false` to disable them over HTTP.

### Optional integrations

Set `openapiEnabled: true` for `GET <authorizedBase>/openapi.json` and `POST <authorizedBase>/rest/<toolName>` on the existing port. Send a JSON object of tool arguments. Use the legacy secret path, OAuth `/mcp` or the client path as the base. Requests carrying Origin require an exact match in `allowedOrigins`. The quota panel remains at `/quota` under that base. Independent clients require `quotaPanelEnabled: true`. OAuth grants can be revoked with `POST /oauth/revoke`.

For external tools, enable `mcpHub.enabled` and configure trusted `command` and `args` entries in `mcpHub.servers` or point `mcpHub.configFiles` at trusted files containing `mcpServers`. The optional `mcp_hub` tool supports `catalog`, `tools`, `call` and `reconnect`, bringing the unrestricted count to 55. Keep these launch settings outside untrusted writable project directories.

After fixing a server configuration, call `mcp_hub` with `{"action":"reconnect","server":"sample"}` to reconnect immediately. Omit `server` to close this caller's connections and clear failure counters. Connections restart on demand. If the caller has any requests in progress, wait for them to finish before resetting.

## Complete 54 Built-in Tools Reference

> Tools are grouped by their `enabledToolGroups` names. All 54 provide MCP `annotations`, including 19 marked `readOnlyHint: true`.

| Group | Tool | Capability | Typical use |
| :--- | :--- | :--- | :--- |
| `core` (18) | `list_dir` | Lists directory entries while skipping build/cache dirs | Quick directory inspection |
| | `read_file` | Reads line ranges (streams files `>10MB` safely without OOM) | Inspect source, logs, or configs |
| | `write_file` | Create, overwrite, or append text with a SHA-256 receipt and an optional idempotency key | Retry a write without appending twice |
| | `edit_file` | Substring replacement preserving BOM & CRLF/LF, unique fuzzy match, auto-backup & `dryRun` | Precision bug fixes & refactors |
| | `find_files` | Recursive wildcard file finder ignoring `node_modules`/`.git`/`build` | Locate files across repo |
| | `grep_search` | Text/regex search (`rg` accelerated with Node fallback), `contextLines` & `filesOnly` | Trace symbols and references |
| | `code_outline` | Extracts classes, functions, methods, headings & JSON keys with line numbers | Survey large files cheaply |
| | `fs_manage` | Safe `mkdir`/`copy`/`move`/`delete` (trash by default)/`restore_backup` | Organize files or undo edits |
| | `save_image_asset` | Saves and validates image assets from local files, Data URLs, or safe public URLs | Persist generated images or visual project assets |
| | `batch_read` | Reads up to 10 files/ranges in one round-trip with fair-quota allocation | Cross-file context gathering |
| | `batch_edit` | Atomic multi-file exact edits validated in memory + optional post-edit `verify` command | Synchronized cross-module edits |
| | `batch_search` | Up to 10 read-only `grep`/`find`/`git` queries in one round-trip | Multi-keyword exploration |
| | `batch_outline` | Structural outlines across up to 40 files in one call | Map large codebases quickly |
| | `project_bootstrap` | Summarize files, Git status, scripts, and docs. Include client notes when `memory` is enabled | Start work in a new repository |
| | `load_guard_status` | Returns 5-min sliding-window local telemetry & state (`NORMAL`/`WARN`/`COMPACT_REQUIRED`) | Check local load mid-session |
| | `load_guard_recover` | Save a checkpoint. Clients with `power` access can also reset the load window | Resume work after a pause |
| | `system_inspect` | Query fixed system information | Inspect tools, processes and ports |
| | `run_pipeline` | Run ordered steps and reference earlier results | Read context before edits |
| `git` (2) | `git_inspect` | Read-only `status` / `diff_stat` / `diff` / `log` | Review workspace diffs & history |
| | `git_action` | Non-interactive `add` / `commit` / `push` / `pull` / `stash` / `checkout` / `branch` | Safe Git write operations |
| `exec` (6) | `run_shell` | UTF-16LE PowerShell (Win) / bash (Unix), sync or async, timeout tree kill | Run builds & system checks |
| | `run_script` | Runs Node.js (CJS/ESM) or Python via UTF-8 temp file without shell quoting issues | Data processing & verification |
| | `run_checks` | Runs up to 6 verification commands concurrently with compact pass/fail summary | Parallel syntax/test checks |
| | `project_diagnostics` | Auto-runs `tsc --noEmit`, `eslint`, or `node --check` | Static health check after edits |
| | `manage_process` | `list_ports`, WMI `start_detached`, `stop_pid`, `safe_cleanup` | Manage local daemons & ports |
| | `terminal_session` | Keep a PowerShell, Bash, Python or Node session | Interactive debugging |
| `agents` (9) | `dispatch_agent` | `list` / `run` opt-in CLI agents (8 presets + custom) & `list_skills` / `read_skill` | Delegate tasks to Codex/Claude/WorkBuddy |
| | `dispatch_antigravity` | Async `agy.exe` runner with `--effort` conflict resolution & sandbox fallback | Heavy local automation |
| | `dispatch_gemini_cli` | Async `@google/gemini-cli` runner supporting OAuth/API Key & `.cmd` shim unwrap | Docs & independent drafts |
| | `wait_task` | Waits for 1 or multiple (`any`/`all`) async tasks with incremental offsets & `sendInput` | Await parallel agent/build runs |
| | `get_task_status` | Reads live task status & incremental stdout/stderr | Monitor background tasks |
| | `list_tasks` | Lists recent tasks newest-first with `status` / `prefix` / `limit` filters | Overview of async jobs |
| | `cancel_task` | Request cancellation on the owning instance and report cleanup status | Check whether a stalled task stopped |
| | `list_antigravity_conversations` | Lists recent local Antigravity conversation IDs and timestamps | Browse prior sessions |
| | `read_conversation_transcript` | Tails latest entries from an Antigravity transcript | Resume interrupted context |
| `memory` (1) | `local_memory` | Read, search, or append client memory. Use `scope: "handoff"` for shared notes | Keep project decisions across sessions |
| `desktop` (15) | `desktop_list_windows` | Lists top-level windows (`pid`, `window_id`, title, bounds) | Locate target app window |
| | `desktop_get_window_state` | Reads Windows UIA tree (`element_token`) & optional screenshot | Inspect desktop UI controls |
| | `desktop_get_desktop_state` | Captures full primary desktop screenshot | Global desktop vision |
| | `desktop_bring_to_front` | Activates and focuses a target window | Switch active window |
| | `desktop_click` | Clicks by `element_token` or pixel `(x, y)` (background first, foreground fallback) | Click desktop controls |
| | `desktop_drag` | Press-drag-release gesture from `(from_x, from_y)` to `(to_x, to_y)` | Sliders, canvas, drag-and-drop |
| | `desktop_type_text` | Types text into UIA element, coordinates, or foreground app (`literal` supported) | Form input & typing |
| | `desktop_hotkey` | Sends single key or hotkey combos (`ctrl+c`, `alt+f4`) | Trigger shortcuts |
| | `desktop_scroll` | Scrolls up/down/left/right in a window or desktop point | Navigate long lists |
| | `desktop_clipboard` | Reads/writes Windows clipboard (plain text, image path, or file path) | Transfer text/assets |
| | `desktop_run_steps` | Executes up to 32 GUI actions in one round-trip with optional end observation | Low-latency UI macros |
| | `desktop_window_control` | Extended `cua-driver` ops (resize, launch/kill app, menus, zoom, record/replay) | Fine-grained window control |
| | `vision_inspect` | Send an image or `crop` region to the configured vision service and map results to screen coordinates | Locate custom controls |
| | `desktop_ocr_find` | Offline Windows WinRT OCR (ZH + EN) returning `(cx, cy)` & optional click | Find text buttons without UIA |
| | `desktop_find_image` | Inline C# multi-scale NCC template matching (zero OpenCV) & optional click | Locate icons & custom buttons |
| `browser` (3) | `browser_devtools` | 33 `chrome-devtools-mcp` actions (DOM/JS/Console/Network/Trace/Lighthouse) | Deep frontend debugging |
| | `browser_cua` | `cua-driver` human-like control over existing browser profiles | Authenticated web workflows |
| | `browser_ask_user` | Request human login or verification | Wait for user confirmation |

---

## 5-Minute Local Rate Guard & Checkpoint Recovery

To keep long tool loops from overwhelming clients, `core/rate-guard.mjs` tracks a local **5-minute sliding window** (`localOnly: true`; it is local telemetry, not Gemini's real cloud token quota):

| Level | Default Thresholds (`core/config.json -> loadGuard`) | Behavior |
| :--- | :--- | :--- |
| **`WARN`** | Calls ≥ `12`, input ≥ `96,000` chars, output ≥ `80,000` chars, write ≥ `48,000` bytes, or duration ≥ `45s` | Executes normally and appends a soft checkpoint reminder |
| **`COMPACT_REQUIRED`** | Calls ≥ `16`, input ≥ `160,000` chars, output ≥ `110,000` chars, write ≥ `96,000` bytes, or duration ≥ `600s` | Blocks further context-expanding tools; allows only `load_guard_status` & `load_guard_recover` |

With `power` access, call `load_guard_recover(action="checkpoint_and_reset", summary="...")` to save a checkpoint under `context_checkpoints/` and reset the shared window of this Hub instance. The `standard` profile can only save a checkpoint using `action="checkpoint"`. Read-only access and paused writes allow `load_guard_status` and deny recovery. Restricted clients can wait for the window to expire or have an authorized client reset it. Recovery leaves cloud chat history unchanged.

---

## Quick Start (3 Minutes)

Run the setup script for your operating system first. Gemini needs a public HTTPS endpoint for remote access. For a local editor using `--stdio`, skip the daemon and tunnel commands and configure the MCP client directly.

### Prerequisites

- Install [Node.js 20+](https://nodejs.org/). The examples use Git to clone the repository on Windows, macOS, and Linux.
- **Public Tunnel (for remote Gemini Web/Desktop, choose one)**:
  - [Tailscale](https://tailscale.com/) (Recommended: free permanent `*.ts.net` HTTPS via `--tailscale`)
  - Or `cloudflared` (in `core/bin/cloudflared.exe` or `PATH`, for Quick or Named Tunnels)
- **Optional**:
  - **Python 3.10+**: only for the Windows Quota HUD (`hud/widget.py`) or `run_script(runtime="python")`
  - **`cua-driver 0.73.1+`**: only for Windows desktop GUI / `browser_cua`
  - **`GEMINI_API_KEY`**: only for `vision_inspect` or API-key mode in `dispatch_gemini_cli`

---

### Option 1: Windows One-Click Setup (Auto-Creates Desktop Ops `.cmd`)

Replace `D:\projects` with the project directory that Hub may access.

```powershell
git clone https://github.com/whishi47/gemini-pilot-hub.git
cd gemini-pilot-hub

# Installs dependencies, generates strong-random core/config.json, scans local CLI agents,
# and creates "Gemini Pilot Hub.cmd" on your Desktop automatically
powershell -NoProfile -File scripts\setup.ps1 -AllowedRoots "D:\projects"

# Optional: register interactive logon autostart task (GeminiPilotDaemon)
# powershell -NoProfile -File scripts\setup.ps1 -AllowedRoots "D:\projects" -RegisterTask

# Optional: scan and enable detected local agents (e.g. codex, claude)
# powershell -NoProfile -File scripts\setup.ps1 -ScanAgents -EnableAgents codex,claude

# Optional: skip desktop shortcut creation
# powershell -NoProfile -File scripts\setup.ps1 -NoDesktopShortcut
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

Add this entry to your MCP client configuration. Replace both example paths with absolute paths to your local installation.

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

The current release is [**v1.3.1**](https://github.com/whishi47/gemini-pilot-hub/releases/tag/v1.3.1). Finish active jobs before upgrading. Older jobs without an owner remain available through local stdio. Installations with an `agents` section must explicitly enable `agy` or `gemini` for their dedicated dispatch tools. See the [changelog](./CHANGELOG.md).

---

## License

Licensed under [GNU AGPL-3.0-only](./LICENSE). Any modified distribution or network service built upon modified versions must disclose corresponding source code under AGPL-3.0.
