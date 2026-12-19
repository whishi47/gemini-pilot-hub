<div align="center">

<img src="./assets/logo.svg" width="96" height="96" alt="Gemini Pilot Hub 蓝色星形标志" />

# Gemini Pilot Hub

**让 Gemini 连接本地开发环境**

通过开源 MCP 服务，在 Gemini 对话中读写代码、运行测试、调试浏览器和调度本地 Agent。

<p>
  <a href="./CHANGELOG.md"><img src="https://img.shields.io/badge/version-v1.3.1-2563eb?style=flat-square" alt="Version v1.3.1" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0--only-16a34a?style=flat-square" alt="License AGPL-3.0-only" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20.0.0-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node >= 20" />
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-0ea5e9?style=flat-square" alt="Cross Platform" />
  <img src="https://img.shields.io/badge/MCP%20Tools-54%20Built--in-6366f1?style=flat-square" alt="54 MCP Tools" />
</p>

<p>
  <strong>简体中文</strong> | <a href="./README_EN.md">English</a>
</p>

<p>
  <a href="#快速开始3-分钟跑通">快速开始</a> ·
  <a href="#54-个内置工具完整速查表">54 个工具</a> ·
  <a href="#框架是如何实现的端到端分层与多-agent-协作原理">架构与协作</a> ·
  <a href="#windows-顶部吸附额度浮窗与多账号原子切号hudwidgetpy">额度浮窗与切号</a> ·
  <a href="#双模式鉴权secretpath--oauth-21--一次性-pin">OAuth 2.1 鉴权</a> ·
  <a href="./CHANGELOG.md">更新日志</a> ·
  <a href="./SECURITY.md">安全策略</a>
</p>

</div>

---

## 第一次用，先试试代码审查

[接入客户端](#快速开始3-分钟跑通) 后，选一个有未暂存改动的 Git 仓库，试着在对话中发出这条请求。

> 查看当前仓库的 Git 差异，列出受影响的模块和建议运行的测试。每条建议都附上对应的文件路径。先不要修改文件。

Hub 在你的电脑上运行。这个例子只需开放 `core` 和 `git` 两组工具，使用 `readonly` 权限即可。Gemini 可以通过 `git_inspect` 查看差异，再用 `grep_search` 和 `read_file` 查找相关测试。

默认提供 **7 组共 54 个工具**。需要改代码、运行测试或调度本地 Agent 时，可以 [按客户端分配权限和工具](#按客户端分配权限和工具)。用于接入外部 stdio 服务的 `mcp_hub` 默认关闭，启用后共 55 个工具。

### 选择接入方式

| 使用场景 | 连接方式 | 如何开始 |
| --- | --- | --- |
| Gemini 网页版或 Windows 桌面端 | Streamable HTTP | 在自定义应用中填写公网 HTTPS 地址，使用 SecretPath 或 OAuth 2.1 与一次性 PIN 鉴权。 |
| 手机端 Gemini | 继续已有对话 | 在手机 App 里继续电脑端的对话。新建带工具的对话时，用手机浏览器打开 [Gemini 网页版](https://gemini.google.com/)。 |
| Claude Desktop、Cursor、VS Code 或 Windsurf | 本机 stdio | 由客户端启动 `node core/mcp-server.mjs --stdio`，无需公网隧道。 |

在 iOS、Linux 和桌面浏览器上，可通过已鉴权的 `/mcp-<随机路径>/quota` 或 OAuth 的 `/quota-panel` 查看额度缓存、错误日志和图片回执。Windows 用户还可启用 [桌面额度浮窗](#windows-顶部吸附额度浮窗与多账号原子切号hudwidgetpy)。

---

## 框架是如何实现的：端到端分层与多 Agent 协作原理

### 从对话到本机工具

Gemini 通过 HTTPS 发送请求，本地编辑器也可以用 stdio 直接启动服务。Hub 根据客户端权限和工具组选择可用工具，文件工具在 `allowedRoots` 指定的目录内读写。

[![客户端、传输、网关、工具和 Agent 的五层架构](./assets/architecture-layers.svg)](./assets/architecture-layers.svg)

<details>
<summary>按层查看源码入口</summary>

| 层级 | 负责什么 | 主要入口 |
| --- | --- | --- |
| 客户端 | 提交请求，展示工具结果 | Gemini 或本地 MCP 客户端 |
| 传输 | 管理 HTTP 服务和隧道，或通过 stdio 接入 | [服务入口](./core/mcp-server.mjs) · [隧道](./core/daemon-tunnel.mjs) |
| 网关 | 验证 HTTP 请求，检查权限和五分钟窗口内的负载 | [HTTP](./core/server/http-entry.mjs) · [权限](./core/security.mjs) · [负载](./core/rate-guard.mjs) |
| 工具 | 按组注册文件、Git、命令、浏览器和桌面等工具 | [工具注册](./core/tools/index.mjs) · [分组](./core/tools/tool-groups.mjs) |
| 任务 | 调度本地 Agent，管理任务状态和日志 | [调度](./core/server/agent-dispatch.mjs) · [任务记录](./core/server/task-registry.mjs) |

</details>

### 让两个 Agent 并行审查一次改动

例如，让一个 Agent 检查接口兼容性，另一个检查测试覆盖。先在本机安装并启用相应的命令行 Agent，再由有执行权限的客户端发起任务。

[![两个后台任务从派发到回传结果的流程](./assets/multi-agent-flow.svg)](./assets/multi-agent-flow.svg)

1. 分别调用 `dispatch_agent`，为每个任务写明审查范围，保存返回的 `taskId`。
2. 用 `get_task_status` 查看进度。通过 `stdoutOffset` 和 `stderrOffset` 只读取新增日志。
3. 用 `wait_task` 传入两个任务 ID 并设置 `waitMode="all"`，等待两份结果后汇总问题、文件路径和测试建议。

独立客户端默认各自保存记忆。需要跨客户端交接时，使用 `local_memory` 并显式指定 `scope: "handoff"`。

<details>
<summary><strong>查看 Mermaid 版架构图</strong></summary>

```mermaid
flowchart LR
    Client["L1 交互终端<br/>(Gemini Web/Desktop · Mobile · IDE stdio)"]
    Tunnel["L2 传输与穿透<br/>(Tailscale Funnel · Cloudflare · stdio)"]
    Gateway["L3 网关与安全治理<br/>(HTTP/stdio · OAuth 2.1/PIN · PathPolicy · rate-guard)"]
    Tools["L4 54 个模块化工具<br/>(File/Batch · Shell/Git · DevTools/CUA · UIA/OCR)"]
    Agents["L5 多 Agent 并发编排<br/>(Codex · Claude Code · WorkBuddy · Antigravity · Gemini CLI)"]
    HUD["Windows 旁路增强<br/>(hud/widget.py 实时额度浮窗 & 原子切号)"]

    Client --> Tunnel --> Gateway --> Tools --> Agents
    HUD -. "250ms 顶部吸附 & Vault 原子切号" .-> Client
```

</details>

---

## 核心能力全景

### 1. 文件编辑、批量检索与 Git
- **一步完成项目热身（`project_bootstrap`）**：单次调用聚合顶层目录树、Git 状态与近期提交、`package.json` 脚本、`README.md`/`AGENTS.md` 摘录以及关联记忆片段。
- **批量查询（`batch_read` / `batch_outline` / `batch_search`）** 会在多个条目之间分配字符预算（默认共 `12,000` 个字符）。小文件用不完的额度会分给较大的文件，避免单个文件占满整个响应。
- **无损精准改码与原子回滚（`edit_file` / `batch_edit` / `fs_manage`）**：自动识别并保留原文件 `UTF-8 BOM` 与 `CRLF`/`LF` 换行符；精确匹配失败时支持唯一缩进容错模糊匹配；修改前自动落盘备份，配合 `fs_manage(action="restore_backup")` 一键还原；`batch_edit` 支持跨文件预校验、失败整体回滚以及改后自动执行 `verify` 命令；删除文件默认移入回收站目录而非直接彻底抹除。
- **安全大文件与加速检索（`read_file` / `find_files` / `grep_search` / `code_outline`）**：超过 `10MB` 的文件自动切换分块流式读取防止 OOM；`grep_search` 若检测到本机安装 `ripgrep (rg)` 自动加速，未安装时无缝回退至纯 Node.js 引擎。
- **非交互 Git（`git_inspect` / `git_action`）**：强制 `GIT_TERMINAL_PROMPT=0` 防止后台卡死，写操作按动作白名单执行。

### 2. 原生脚本、UTF-8 Shell、进程治理与多 Agent 调度
- **免 Shell 直跑脚本（`run_script`）**：通过临时 UTF-8 文件直接运行 Node.js（`.cjs` / `.mjs`）与 Python 源码，彻底规避 Windows PowerShell 5.1 吞双引号和编码乱码。
- **防乱码 Shell 与并发校验（`run_shell` / `run_checks` / `project_diagnostics`）**：Windows 端默认以 UTF-16LE `-EncodedCommand` 执行 PowerShell（超长命令自动切换 UTF-8 BOM 临时脚本），屏蔽冗余 CLIXML 进度流；超长输出保留头部+尾部并将完整日志溢出落盘至 `tmp_captures/spills/`；超时按整棵进程树强制回收。
- **可插拔多智能体调度（`dispatch_agent` / `dispatch_antigravity` / `dispatch_gemini_cli`）**：支持 `list` 查看本机已检测/已启用代理、`run` 异步派活、`list_skills` / `read_skill` 发现并读取本地 `SKILL.md` 技能；所有代理默认关闭，由用户按需启用。
- **任务全生命周期管控（`wait_task` / `get_task_status` / `list_tasks` / `cancel_task`）**：支持单任务交互输入（`sendInput`）、增量日志偏移（`stdoutOffset`/`stderrOffset`）、多任务并发等待（`waitMode="any"|"all"`）以及进程树级取消。

### 3. 双栈浏览器控制
- **`browser_devtools`**：桥接 `chrome-devtools-mcp` 全量 33 个操作，自动探测本机 `9222` 远程调试端口，未找到时使用独立缓存目录（`~/.cache/gemini-pilot-hub-chrome`）拉起，遇 Profile 锁冲突自动切 `--isolated` 重试，支持快照、脚本求值、网络/控制台捕获、性能追踪与 Lighthouse。
- **`browser_cua`**：桥接 `cua-driver 0.73.1+`，模拟真实键鼠操作日常登录态浏览器，支持导航、点击、输入、下拉选择、弹窗处理、下载与文件上传。

### 4. Windows 桌面自动化与三套视觉定位
- **窗口与 UIA 操控（12 工具）**：支持枚举窗口、获取无障碍控件树与 `element_token`、后台静默点击（不支持时自动回退前台）、平滑拖拽、文本输入（含 `literal` 原样输入）、热键、滚动、剪贴板读写（文本/图片/文件）以及单次往返多步连招（`desktop_run_steps`）。
- **三套视觉定位引擎（3 工具）**：
  - `desktop_ocr_find`：直接调用 Windows 原生离线 **WinRT OCR**（支持中英文与 `a|b` 多关键词），不上传任何截图即可返回精确中心像素坐标并可选立即点击。
  - `desktop_find_image`：使用内联 C#（`.NET System.Drawing`）实现粗到精两阶段多尺度 **NCC 模板匹配**，零 Python/OpenCV 依赖。
  - `vision_inspect` 将图片或截图发送给配置的视觉服务（如 Gemini API）。可用 `crop` 限定发送区域，返回的坐标会换算到原图。

### 5. 5 分钟本地负载门阀（2 工具）
- 详见下方 [本地负载门阀机制](#5-分钟本地负载门阀与检查点恢复)。

### 6. Windows 顶部吸附额度浮窗 + 一键桌面运维面板
- 详见下方 [额度浮窗与原子切号](#windows-顶部吸附额度浮窗与多账号原子切号hudwidgetpy) 与 [桌面运维面板](#桌面一键运维面板gemini-pilot-hubcmd)。

---

## 按客户端分配权限和工具

默认提供 54 个工具。建议先在 `core/config.json` 中指定最小的 `allowedRoots`，再选择权限档位。只查看项目可用 `readonly`，需要编辑文件和保存图片可用 `standard`。仅受信的客户端使用默认的 `power`，它可以执行本机命令。未知档位按只读处理。`pauseWrites: true` 可暂停新的写入与执行请求，MCP 返回 `WRITES_PAUSED`，REST 返回 HTTP 423。

| 工具组 | 数量 | 用途 |
| --- | ---: | --- |
| `core` | 18 | 文件、图片、批处理、检索、系统检查、流水线和负载管理 |
| `git` | 2 | 版本查询和变更 |
| `exec` | 6 | 命令、脚本、诊断、进程和交互终端 |
| `agents` | 9 | Agent 调度、会话和异步任务 |
| `memory` | 1 | 客户端记忆与显式交接 |
| `desktop` | 15 | 桌面操作与视觉定位 |
| `browser` | 3 | 浏览器控制和人工接管 |
| `mcp_hub` | 1 | 可选的外部 stdio 聚合，默认关闭 |

在 `clientPaths` 中为每个客户端生成随机路径、唯一的小写 `clientId` 和独立的 `bearerToken`。以下字段可以合并到已有的客户端配置中，让审查人员只在一个项目内列目录、搜索和读文件。请按实际位置替换示例目录。

```json
{
  "securityProfile": "readonly",
  "allowedRoots": ["D:/projects/review"],
  "enabledToolGroups": ["core"],
  "enabledTools": ["list_dir", "grep_search", "read_file"]
}
```

- 全局与客户端的工具组、单项工具清单取交集。省略 `enabledTools` 时沿用工具组，`enabledTools: []` 关闭全部工具。`enabledToolGroups: []` 沿用原有含义，表示不限制分组。
- 客户端省略 `allowedRoots` 时继承全局目录，显式空数组拒绝文件访问。指定目录须为绝对路径，文件与链接目标都要满足两层授权。全局 `allowAllPaths: true` 仍保留客户端限制。运行 `npm run doctor` 检查配置。
- `local_memory` 和 `project_bootstrap` 使用独立路径对应的私有记忆。显式指定 `scope: "handoff"` 才读写共享交接记录。命令、终端及外部程序使用宿主系统权限，详见[安全说明](./SECURITY.md)。

### 常用操作

- `run_pipeline` 接收 1 至 15 个 `steps`。每步指定 `tool`、`arguments` 和可选的 `id`，后续步骤可通过 `{{steps.read.text}}` 引用别名为 `read` 的结果。每步都检查权限，整条流水线计一次调用，累计写入字节。默认遇错停止，可用 `returnAllSteps` 和 `maxOutputChars` 控制输出。
- 轮询 `get_task_status` 或 `wait_task` 时传 `summaryOnly: true`，只取任务状态、时间、退出码与累计输出字符数。简报优先于 `raw`，不返回日志或新游标。需要日志时取消简报模式，继续使用原来的偏移量。
- 流水线默认在任务异常结束或批量等待中有任务缺失时停止。收到 `handoffRequired: true` 时立即交还控制权，即使设置了 `continueOnError`。用户确认完成后再提交剩余步骤。
- `terminal_session` 按 `start`、`send`、`read`、`close` 操作。用返回的 `sessionId` 续用进程，按 `nextOffset` 继续读取。`expectRegex` 可等待提示符，超时会尝试结束进程树，检查 `cleanupConfirmed` 确认结果。
- `system_inspect` 支持 `overview`、`disk`、`directory`、`file_stat`、`toolchain`、`processes`、`ports` 和 `scheduled_tasks`。受限平台或缺少依赖时请先运行 `npm run doctor`。
- `edit_file` 与 `batch_edit` 的每项编辑可带 `expectedSha256`。单文件 `verify: true` 回读校验，批量 `verify.command` 需要执行权限。批量校验失败默认回滚，发现并发修改时保留现场。用 `fs_manage` 的 `list_checkpoints` 查看记录，核对后用 `restore_checkpoint` 和 `checkpointId` 手动恢复。
- `write_file` 和 `edit_file` 按调用身份、操作和路径区分幂等键。近期回执仍在缓存且未超过 5 分钟时，同一键重试只返回历史回执，不会撤销后续修改。每个独立操作请使用新键。遇到写入锁冲突可稍后以原键重试，摘要冲突需先重新读取文件。
- 同一台机器共享数据目录的 Hub 实例共同协调文本写入。其他编辑器不参与锁协议，建议编辑时携带 `expectedSha256`。备份与文件检查点只对创建身份可用，旧版未记录归属的备份和检查点仅从本机 stdio 入口恢复。
- 关闭 `memory` 工具组后，`project_bootstrap` 返回空的 `memoryHits`。任务取消由创建进程的实例执行，`NOT_OWNER` 表示没有控制句柄，`CLEANUP_FAILED` 表示未确认取消。请检查任务最新状态，避免重复派发。
- `browser_ask_user` 可请求用户手动登录。stdio 不弹出系统通知。HTTP 桌面通知可通过 `desktopNotifications: false` 关闭。

### 可选接入

设置 `openapiEnabled: true` 后，同一端口提供 `GET <authorizedBase>/openapi.json` 和 `POST <authorizedBase>/rest/<toolName>`。POST 正文直接传工具参数的 JSON 对象。基础路径沿用传统密钥路径、OAuth 的 `/mcp` 或独立客户端路径。携带 Origin 的请求只允许 `allowedOrigins` 中的精确来源。额度面板仍在基础路径下的 `/quota`，独立客户端需要显式设置 `quotaPanelEnabled: true`。在 OAuth 模式可通过 `POST /oauth/revoke` 撤销授权。

仅在需要外部工具时设置 `mcpHub.enabled: true`，并在 `mcpHub.servers` 配置受信进程的 `command` 和 `args`，或用 `mcpHub.configFiles` 指定含 `mcpServers` 的受信配置文件。`mcp_hub` 提供 `catalog`、`tools`、`call` 和 `reconnect`，完整启用后共 55 个工具。请勿让不受信的项目改写启动命令或配置文件。

修正外部服务配置后，调用 `mcp_hub` 并传入 `{"action":"reconnect","server":"sample"}` 可立即重连指定服务。省略 `server` 会回收当前调用方的全部连接并重置失败计数，下次使用时按需连接。有请求正在执行时，请等待请求结束再重置。

## 54 个内置工具完整速查表

> 按 `enabledToolGroups` 的配置名称分组。54 个工具都提供 MCP `annotations`，其中 19 个标记为 `readOnlyHint: true`。

| 工具组 | 工具名 | 核心能力 | 典型场景 |
| :--- | :--- | :--- | :--- |
| `core` (18) | `list_dir` | 列出目录内容，默认跳过缓存与构建目录 | 快速浏览目录布局 |
| | `read_file` | 按行范围读取文件（`>10MB` 自动分块流式读取防 OOM） | 精确查看源码、日志或配置 |
| | `write_file` | 创建、覆盖或追加文本，返回 SHA-256 回执，支持幂等键 | 重试写入时避免重复追加 |
| | `edit_file` | 局部文本替换，自动保留 BOM 与 CRLF/LF，支持唯一缩进模糊匹配、自动备份与 `dryRun` | 精准修 Bug 与局部重构 |
| | `find_files` | 按通配符递归定位文件，自动忽略 `node_modules`/`.git`/`build` 等 | 查找目标文件路径 |
| | `grep_search` | 全目录文本/正则检索（优先自动调用 `rg`，缺失时回退纯 Node），支持 `contextLines` 与 `filesOnly` | 追踪符号定义与引用 |
| | `code_outline` | 提取单文件类、函数、方法、标题与 JSON 顶层键及行号 | 阅读大文件前先看骨架省上下文 |
| | `fs_manage` | 安全执行 `mkdir`/`copy`/`move`/`delete`/`restore_backup`（删除默认入回收站） | 整理文件或一键撤销误改 |
| | `save_image_asset` | 从本地文件、Data URL 或安全的公网地址保存并校验图片资源 | 保存模型生成图片或项目视觉素材 |
| | `batch_read` | 单次读取最多 10 个文件或行段（按文件分配字符预算） | 跨文件联查减少往返 |
| | `batch_edit` | 跨文件原子批量替换（先内存全校验，失败回滚），可选改后立即跑 `verify` 命令 | 跨模块同步改动并当场验证 |
| | `batch_search` | 单次合并执行最多 10 条 `grep`/`find`/`git` 只读查询 | 多关键词并发摸排 |
| | `batch_outline` | 单次提取最多 40 个文件的结构大纲（公平配额） | 快速建立多模块心智模型 |
| | `project_bootstrap` | 汇总目录、Git 状态、脚本和文档摘录。启用 `memory` 后可返回客户端记忆片段 | 接手新项目 |
| | `load_guard_status` | 返回本地 5 分钟滑动窗口指标与当前水位（`NORMAL`/`WARN`/`COMPACT_REQUIRED`） | 长任务中途核查本地负载状态 |
| | `load_guard_recover` | 保存本地检查点，`power` 客户端还可重置负载窗口 | 记录任务进度并恢复工作 |
| | `system_inspect` | 用固定查询获取系统信息 | 核对工具链、进程和端口 |
| | `run_pipeline` | 顺序调用工具并引用前序结果 | 批量操作前先读取上下文 |
| `git` (2) | `git_inspect` | 只读查询 `status` / `diff_stat` / `diff` / `log` | 审查当前工作区改动与提交历史 |
| | `git_action` | 非交互执行 `add` / `commit` / `push` / `pull` / `stash` / `checkout` / `branch` | 安全提交与分支切换 |
| `exec` (6) | `run_shell` | 执行本地 Shell（Win 下 UTF-16LE PowerShell / Unix 下 bash），支持同步与异步、超时杀树 | 执行构建命令与系统排查 |
| | `run_script` | 通过 UTF-8 临时文件直跑 Node.js（CJS/ESM）或 Python 源码，支持参数与异步 | 运行复杂数据处理或验证脚本 |
| | `run_checks` | 并发运行最多 6 条校验命令并返回紧凑通过/失败汇总 | 一次跑完语法检查与测试 |
| | `project_diagnostics` | 自动识别并运行 `tsc --noEmit`、`eslint` 或 `node --check` 汇总报错行 | 改码后静态体检 |
| | `manage_process` | 查端口监听（`list_ports`）、WMI 脱离拉起后台服务（`start_detached`）、按 PID 终止、安全清理 | 管理本地常驻服务与排查端口占用 |
| | `terminal_session` | 保持 PowerShell、Bash、Python 或 Node 进程 | 分轮调试 |
| `agents` (9) | `dispatch_agent` | 列出/调用本机已启用的 CLI Agent（含 8 大预设 + 自定义）以及本地 `SKILL.md` 技能 | 把重型编码任务委派给 Codex / Claude 等 |
| | `dispatch_antigravity` | 异步派活给本机 `agy.exe`，自动处理模型后缀与 `--effort` 冲突、Win10 沙箱回退与代理注入 | 复杂多步本地自动化与重构 |
| | `dispatch_gemini_cli` | 异步派活给 `@google/gemini-cli`，自动识别 OAuth/API Key 并解包 `.cmd` 直跑 JS 入口 | 仓库文档分析与独立草稿生成 |
| | `wait_task` | 等待单个或多个（`any`/`all`）异步任务完成，支持增量日志偏移与 `sendInput` | 等待后台构建或 Agent 跑完 |
| | `get_task_status` | 查询异步任务实时状态与增量标准输出/错误（支持本地日志智能压缩） | 追踪长耗时后台任务 |
| | `list_tasks` | 按开始时间降序查看近期任务，支持按 `status` / `prefix` / `limit` 过滤 | 总览所有异步任务 |
| | `cancel_task` | 请求终止当前实例中的后台任务，并返回清理状态 | 检查卡住的任务是否已停止 |
| | `list_antigravity_conversations` | 列出本机 Antigravity 历史会话 ID 与更新时间 | 检索历史会话记录 |
| | `read_conversation_transcript` | 尾部低内存读取指定 Antigravity 会话最新记录 | 续接中断的上下文 |
| `memory` (1) | `local_memory` | 读取、检索或追加客户端私有记忆，使用 `scope: "handoff"` 读写共享记录 | 跨会话保留项目约定 |
| `desktop` (15) | `desktop_list_windows` | 枚举桌面顶层窗口，返回 `pid`、`window_id`、标题与坐标尺寸 | 定位目标软件窗口 |
| | `desktop_get_window_state` | 读取目标窗口 UIA 控件树（返回 `element_token`）与可选截图 | 识别桌面应用按钮与输入框 |
| | `desktop_get_desktop_state` | 捕获主屏完整截图用于视觉定位 | 获取桌面全局画面 |
| | `desktop_bring_to_front` | 激活并将目标窗口置前 | 切换当前前台焦点窗口 |
| | `desktop_click` | 按 `element_token` 或像素坐标点击（优先后台静默，不可用时可切前台） | 点击桌面控件或画布坐标 |
| | `desktop_drag` | 执行按住-拖拽-释放鼠标手势 | 拖拽滑块、画布或界面元素 |
| | `desktop_type_text` | 向指定控件、窗口坐标或当前焦点窗口输入文本（支持 `literal`） | 自动填表与输入指令 |
| | `desktop_hotkey` | 发送单键或组合快捷键（如 `ctrl+c`、`alt+f4`） | 触发快捷键与关闭弹窗 |
| | `desktop_scroll` | 在指定窗口或坐标位置上下左右滚动 | 浏览长列表与文档 |
| | `desktop_clipboard` | 读写 Windows 系统剪贴板（支持文本、本地图片路径与文件路径） | 跨软件传递文本或素材 |
| | `desktop_run_steps` | 单次请求连续执行最多 32 步 GUI 动作并可选末尾观测 UIA 状态 | 降低网络延迟批量执行操作 |
| | `desktop_window_control` | 扩展控制：改窗体尺寸、启停应用、菜单调用、光标缩放、驱动体检与录制回放 | 精细化窗口与进程操控 |
| | `vision_inspect` | 将图像或 `crop` 选区交给配置的视觉服务，换算为全图坐标，可选点击 | 定位复杂图形 |
| | `desktop_ocr_find` | Windows 离线 WinRT OCR（中英文），返回匹配文本精确中心坐标并可选立即点击 | 无 UIA 控件树的文字按钮定位 |
| | `desktop_find_image` | 本地内联 C# 多尺度 NCC 模板找图，零 Python/OpenCV 依赖，可选立即点击 | 固定图标、红点与自绘按钮定位 |
| `browser` (3) | `browser_devtools` | 桥接 `chrome-devtools-mcp` 全量 33 动作（DOM/JS/Console/Network/性能/Lighthouse） | 前端深度调试与自动化测试 |
| | `browser_cua` | 桥接 `cua-driver` 拟人操控本地浏览器（含文件上传与弹窗处理） | 操作日常已登录网页 |
| | `browser_ask_user` | 提示用户手动处理登录或验证码 | 等待用户确认 |

---

## 5 分钟本地负载门阀与检查点恢复

为了防止 AI 在长轮次工具调用中不断拉取大段文本导致客户端卡死或上下文崩溃，`core/rate-guard.mjs` 在本地维护了一个 **5 分钟滑动窗口**（注意：这是本机统计的近似负载信号，`load_guard_status` 明确标记 `localOnly: true`，不代表模型云端真实 Token 百分比）：

| 档位 | 默认触发阈值（可在 `core/config.json -> loadGuard` 调整） | 系统行为 |
| :--- | :--- | :--- |
| **`WARN`（软预警）** | 窗口内调用 ≥ `12` 次，或输入 ≥ `96,000` 字符，或响应 ≥ `80,000` 字符，或写入 ≥ `48,000` 字节，或单次耗时 ≥ `45s` | 工具正常执行，在响应末尾附加阶段性汇总提醒 |
| **`COMPACT_REQUIRED`（硬暂停）** | 窗口内调用 ≥ `16` 次，或输入 ≥ `160,000` 字符，或响应 ≥ `110,000` 字符，或写入 ≥ `96,000` 字节，或窗口持续 ≥ `600s` | 拦截后续会继续膨胀上下文的工具调用，仅放行 `load_guard_status` 与 `load_guard_recover` |

触发硬暂停后，`power` 客户端可调用 `load_guard_recover(action="checkpoint_and_reset", summary="当前进展摘要")`，将当前进展与近期调用快照写入 `context_checkpoints/` 并清空本实例的共享窗口。`standard` 只能用 `action="checkpoint"` 保存检查点。只读或暂停写入时可查询 `load_guard_status`，恢复操作会被拒绝。受限客户端可等待窗口过期或由有权限的客户端恢复。云端对话历史保持不变。

---

## 快速开始（3 分钟跑通）

先按操作系统运行安装脚本，再选择连接方式。Gemini 远程接入需要公网 HTTPS 地址。本地编辑器使用 `--stdio` 时，跳过守护进程和隧道启动步骤，直接配置 MCP 客户端。

### 前置环境

- 安装 [Node.js 20+](https://nodejs.org/)。下方示例使用 Git 克隆仓库，适用于 Windows、macOS 和 Linux。
- **公网穿透（远程接入 Gemini Web/Desktop 时二选一）**：
  - [Tailscale](https://tailscale.com/)（推荐，使用 `--tailscale` 获得免费永久 `*.ts.net` HTTPS，无需购买域名）
  - 或 `cloudflared`（放入 `core/bin/cloudflared.exe` 或加入 `PATH`，支持临时快速隧道与自有域名命名隧道）
- **可选组件**：
  - **Python 3.10+**：仅在启用 Windows 顶部吸附额度浮窗（`hud/widget.py`）或使用 `run_script(runtime="python")` 时需要
  - **`cua-driver 0.73.1+`**：仅在使用 Windows 桌面 GUI / `browser_cua` 工具时需要（默认路径 `%LOCALAPPDATA%\Programs\Cua\cua-driver\bin\cua-driver.exe`）
  - **`GEMINI_API_KEY`**：仅在使用 `vision_inspect` 或以 API Key 模式运行 `dispatch_gemini_cli` 时需要

---

### 方式一：Windows 一键安装（推荐，自动生成桌面运维 `.cmd`）

请将 `D:\projects` 替换为允许 Hub 访问的项目目录。

```powershell
git clone https://github.com/whishi47/gemini-pilot-hub.git
cd gemini-pilot-hub

# 一键安装依赖、生成强随机 core/config.json、扫描本机 CLI 智能体
# 并默认在当前用户桌面自动生成运维快捷入口「Gemini Pilot Hub.cmd」
powershell -NoProfile -File scripts\setup.ps1 -AllowedRoots "D:\projects"

# 如需同时注册开机交互式自启任务（GeminiPilotDaemon，运行在真实桌面 WinSta0\Default），追加 -RegisterTask：
# powershell -NoProfile -File scripts\setup.ps1 -AllowedRoots "D:\projects" -RegisterTask

# 如需在安装时启用已检测到的本地 Agent（例如 codex 与 claude）：
# powershell -NoProfile -File scripts\setup.ps1 -ScanAgents -EnableAgents codex,claude

# 如不希望在桌面创建快捷 .cmd，可追加 -NoDesktopShortcut：
# powershell -NoProfile -File scripts\setup.ps1 -NoDesktopShortcut
```

启动服务（任选一种模式）：

```powershell
# 1. 免费永久公网 HTTPS（推荐，需先登录 Tailscale 并开启 MagicDNS & Funnel）
node core\daemon.mjs --tailscale

# 2. Cloudflare 临时公网地址（无需账号和域名，重启后地址会变化）
node core\daemon.mjs --quick

# 3. 自有域名 Cloudflare Named Tunnel（需先配置 core/tunnel-config.yml）
node core\daemon.mjs --named

# 4. 仅本机监听（不启动公网隧道）
node core\daemon.mjs --local
```

运行测试与隔离端口端到端验收（使用临时端口 `28990`，绝不干扰线上服务）：

```powershell
npm test
npm run verify
```

---

### 桌面一键运维面板（`Gemini Pilot Hub.cmd`）

运行 `scripts\setup.ps1` 后，你的桌面会自动出现 **`Gemini Pilot Hub.cmd`**（内部调用仓库内的 `ops\panel.cmd`，GBK + CRLF 编码，双击无乱码）。无需记忆任何命令，双击即可操作：

| 菜单项 | 功能说明 |
| :---: | :--- |
| **`[1]`** | 查看本机 MCP `/health` 健康状态、当前公网接入地址与今日日志行数 |
| **`[2]`** | 安全停止并重启守护进程，自动轮询等待 `/health` 就绪 |
| **`[3]`** | 查看今日守护日志（`daemon-YYYY-MM-DD.log`）与错误日志（`errors-YYYY-MM-DD.log`） |
| **`[4]`** | 同时打印本地与公网完整 MCP 接入 URL（自动适配 `oauth2` 与 `legacy` 模式） |
| **`[5]`** | 一键切换 Windows 额度浮窗开机托管开关（`core/config.json -> hudWidget`） |
| **`[6]`** | 查看当前 OAuth 2.1 一次性审批 PIN（直接调用 `node core/mcp-server.mjs --oauth-pin`） |
| **`[7]`** | 卸载 Windows 计划任务（`GeminiPilotDaemon` / `GeminiPilotWatchdog`） |

---

### 方式二：macOS / Linux 安装与启动

```bash
git clone https://github.com/whishi47/gemini-pilot-hub.git
cd gemini-pilot-hub

bash scripts/setup.sh
bash scripts/start.sh          # 交互选择 Tailscale / Cloudflare / Local 模式
# 或直接指定参数启动：
# node core/daemon.mjs --tailscale
# node core/daemon.mjs --local
```

---

### 方式三：标准 `--stdio` 本地直连（Claude Desktop / Cursor / VS Code）

无需开启公网隧道，在任意支持 MCP 的本地客户端配置中加入以下条目即可（将路径替换为你本机仓库路径）：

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

## 公网穿透配置指南

### 方案 A：Tailscale Funnel（零域名免费永久 HTTPS，推荐）
1. 安装并登录 [Tailscale](https://tailscale.com/)，在 Tailscale 后台启用 **MagicDNS** 与 **Funnel**。
2. 运行 `node core/daemon.mjs --tailscale`（或在 `core/config.json` 中设置 `"tunnelMode": "tailscale-funnel"`）。
3. 守护进程会自动探测你的 `*.ts.net` 域名，将 MCP 接入地址写入 `core/current-public-url.txt`，将跨平台额度面板地址写入 `core/current-quota-panel-url.txt`，并自动对外网 `/health` 做连通性自检。

### 方案 B：Cloudflare Named Tunnel（自有固定域名）
```powershell
cloudflared tunnel login
cloudflared tunnel create gemini-pilot
cloudflared tunnel route dns gemini-pilot mcp.yourdomain.com
```
1. 复制 `core/tunnel-config.example.yml` 为 `core/tunnel-config.yml`，填入你的 Tunnel UUID、凭证 JSON 路径与域名。
2. 在 `core/config.json` 中设置 `"tunnelMode": "cloudflare-named"` 与 `"publicDomain": "mcp.yourdomain.com"`。
3. 重启守护进程即可通过固定域名访问。

> **代理防干扰说明**：守护进程拉起 `cloudflared` 时默认会清空系统 `HTTP_PROXY`/`HTTPS_PROXY` 环境变量以防局部代理劫持隧道端口；若你的网络环境必须经代理连接 Cloudflare，可在 `core/config.json` 中显式配置 `"tunnelProxy": "http://127.0.0.1:7897"`。

---

## 接入 Gemini 自定义应用与开启「始终允许」

1. 打开 **Gemini 网页版（`gemini.google.com`）或 Gemini 桌面端** → **设置** → **关联应用（Apps / Custom apps）** → **添加自定义应用**。
2. 填入你的公网 MCP 地址：
   - **Legacy SecretPath 模式（默认）**：从桌面 `Gemini Pilot Hub.cmd` 菜单 `[4]` 或 `core/current-public-url.txt` 复制形如 `https://<你的域名>/mcp-<32位十六进制>` 的链接；
   - **OAuth 2.1 模式**：填入 `https://<你的域名>/mcp`（表单中 `Client ID` 与 `Client Secret` 留空即可自动走动态注册，随后在弹出的网页输入一次性 PIN 审批）。
3. **强烈建议开启「始终允许（Always allow）」**：
   - 保存连接器后，在关联应用列表中点开 **Gemini Pilot Hub**，将工具调用确认策略改为 **始终允许**，日常连续读写与排查即可全自动运行，无需每次手动点击确认；
   - 如果后续升级版本导致工具列表变化，Gemini 可能会重置授权策略，届时重新勾选一次「始终允许」即可。

---

## 双模式鉴权（SecretPath / OAuth 2.1 + 一次性 PIN）

在 `core/config.json` 中通过 `"authMode"` 字段切换（支持热重载或重启生效）：

### 1. `legacy`（默认）：SecretPath 高熵直连
- 首次初始化自动生成 128 位高熵随机路径 `/mcp-<32位十六进制>`，服务端采用 `crypto.timingSafeEqual` 常量时间比对，并对错误请求按源 IP 实施 60 秒窗口限流（触发返回 `429 Too Many Requests`）。
- 如客户端支持自定义请求头，可额外开启 `"requireBearerHeader": true`，强制携带 `Authorization: Bearer <bearerToken>` 双重校验。

### 2. `oauth2`：严格 OAuth 2.1 + PKCE + 一次性本机 PIN
完整实现 MCP 远程授权规范：
- 元数据发现：`GET /.well-known/oauth-protected-resource` 与 `GET /.well-known/oauth-authorization-server`
- 动态客户端注册：`POST /oauth/register`（RFC 7591，默认限制仅允许回调白名单域名与回环地址）
- 授权与防重放：`GET/POST /oauth/authorize`（强制 `S256` PKCE + CSRF 令牌 + 一次性 12 位本机审批 PIN，连续错 5 次自动锁定 5 分钟）
- 令牌签发与刷新：`POST /oauth/token`（支持 `authorization_code` 与 `refresh_token`；开启 `"oauthRotateRefreshTokens": true` 时每次刷新自动轮换并阻断旧令牌重放）
- **查看当前 PIN（与运行中服务持久化同步）**：
  ```powershell
  node core/mcp-server.mjs --oauth-pin
  ```
  或直接双击桌面 **`Gemini Pilot Hub.cmd`** 选择 **`[6]`**。每次审批通过后 PIN 会立即自动轮换并落盘至受保护的 `oauth-state.json`。

---

## Windows 顶部吸附额度浮窗与多账号原子切号（`hud/widget.py`）

> 该组件为 Windows 桌面端专属增强模块；核心 MCP 服务端不依赖 Python，可在三端独立运行。

### 核心能力
- **高 DPI 精准顶部吸附**：每 250ms 追踪 `Gemini.exe` 主窗口 DWM 可见边框，单层玻璃悬浮条自动水平居中吸附在标题栏顶部；支持一键折叠为极简细条（仅显 `5h` / `7天` 剩余百分比与 3 枚精简按钮），右键菜单可切换「跟随吸附 / 始终置顶」。
- **真实剩余额度同步**：基于 Playwright 复用系统自带的 **Microsoft Edge（`channel="msedge"`）**，后台无头抓取 `gemini.google.com/usage` 的真实 5 小时与每周剩余比例及重置倒计时，**无需额外下载几百 MB 的 Chromium 内核**。
- **同盘毫秒级原子切号**：内置多账号管理弹窗，支持添加多个账号、改名、并行刷新余量；切换账号时，在 `%APPDATA%` 同一磁盘分区下将 `Gemini` 目录与 `Gemini-Pilot-Vault/<账号ID>` 执行原子目录互换并重启桌面端，各账号登录态完全隔离且毫秒完成。

### 1. 安装 Python 依赖

```powershell
pip install -r hud/requirements.txt
# 仅包含 3 个包：PyQt6>=6.6.0, pywin32>=306, playwright>=1.45.0
```

### 2. 启动与托管方式

- **独立启动调试**：
  ```powershell
  python hud/widget.py
  # 默认自动定位到仓库下的 core/ 数据目录，也可显式指定：
  # python hud/widget.py --data-dir core
  ```
- **由守护进程无黑框自动托管**：
  1. 双击桌面 **`Gemini Pilot Hub.cmd`** → 输入 **`5`** 开启 `hudWidget`（或在 `core/config.json` 中设置 `"hudWidget": true`）；
  2. 若系统装有多个 Python，可在 `core/config.json` 中设置 `"pythonPath": "C:\\Path\\To\\python.exe"`；
  3. 选择菜单 **`[2]`** 重启服务，`core/daemon.mjs` 会自动调用同目录 `pythonw.exe` 无控制台窗口启动浮窗。

### 3. 首次使用步骤
1. 启动浮窗后，点击 **「登录查额」**，程序会使用独立 Edge Profile 打开 `gemini.google.com/usage`；
2. 完成 Google 账号登录后关闭该 Edge 窗口，浮窗立即转为无头静默定时刷新（默认每 3 分钟同步一次）；
3. 如需管理多账号，点击账号图标打开管理弹窗即可新增账号并一键切换。

---

## 多智能体编排与本地技能（`dispatch_agent`）

`core/server/agent-dispatch.mjs` 内置了 8 个主流本地 CLI 代理模板，并支持在 `core/config.json -> agents` 中添加任意自定义 CLI：

| Agent ID | 对应工具 | 默认调用模板 |
| :--- | :--- | :--- |
| `agy` | Antigravity CLI (`agy.exe`) | 内置执行器（自动处理 `--mode` 与 `--effort`） |
| `gemini` | Gemini CLI (`@google/gemini-cli`) | 内置执行器（自动识别 OAuth/API Key 并解包 `.cmd`） |
| `claude` | Claude Code CLI | `claude -p "{{prompt}}" --output-format text --dangerously-skip-permissions --no-session-persistence` |
| `codex` | OpenAI Codex CLI | `codex exec --skip-git-repo-check "{{prompt}}"` |
| `cline` | Cline CLI | `cline -y "{{prompt}}"` |
| `opencode` | OpenCode CLI | `opencode run "{{prompt}}"` |
| `aider` | Aider CLI | `aider --yes-always --no-auto-commits --message "{{prompt}}"` |
| `dsh` | DeepSeek Harness CLI | `dsh headless "{{prompt}}"` |

- **扫描与授权**：运行 `scripts\setup.ps1 -ScanAgents` 查看本机已安装的代理，再执行 `-EnableAgents codex,claude` 或直接修改 `core/config.json` 启用。
- **接入 WorkBuddy 或任意自定义 CLI Agent 示例**：
  只要目标工具支持命令行非交互执行，只需在 `core/config.json -> agents` 中登记一条模板，主控 AI 即可通过 `dispatch_agent(action="run", agent="workbuddy", prompt="...")` 将其纳入并发编排：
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
- **本地 `SKILL.md` 自动发现**：`dispatch_agent(action="list_skills")` 自动扫描 `~/.agents/skills`、`~/.claude/skills`、`~/.codex/skills`、`~/.gemini/skills`、`~/.dsh/skills` 及 `config.json -> skillDirs` 下的所有技能文档。

---

## 安全边界与合规说明

### 多层本地防线
1. **目录边界与防逃逸**：默认 `allowAllPaths: false`，所有文件读写、批量操作与浏览器上传均经过 `PathPolicy` 与 `fs.realpathSync` 校验，阻断 `..` 路径穿越、符号链接与 Windows Junction 逃逸。
2. **敏感路径硬黑名单**：默认禁止 AI 读取或修改 `config.json`、`oauth-state.json`、`hud-accounts.json`、`usage-profiles/`、`Gemini-Pilot-Vault/`、`.ssh/`、`.aws/`、浏览器 Cookie/Login Data 等高敏文件。
3. **Secret Shield 输出脱敏**：自动检测返回文本中的常见密钥格式并替换为脱敏标记，避免无意间把本机凭据回传至云端对话。
4. **单行 JSONL 审计与 SHA-256 写入回执**：全部工具调用记录脱敏写入审计日志；`write_file`、`edit_file` 与 `save_image_asset` 自动记录内容摘要、请求号和结果状态，并支持网络重试防重复追加。
5. **零网页后台端口**：额度面板复用已经鉴权的 MCP HTTP 入口，不监听多余管理端口。

### 账号与使用合规
- 本项目仅通过官方标准 MCP 协议、官方未修改本地 CLI 及用户自行申请的正规 API Key 运行，**不逆向客户端、不窃取或转发官方 OAuth 凭证、不提供裸模型反代**。
- 本项目面向**个人单机开发与效率自用**，请勿将其改造为多人共享账号池、公开代理服务或用于违反第三方平台条款的自动化行为。

---

## 测试与质量验收

```powershell
npm run check
npm test
npm run verify
npm run doctor
```

---

## 常见问题（FAQ）

<details>
<summary><strong>1. 运行 <code>scripts\setup.ps1</code> 后没有在桌面看到 <code>Gemini Pilot Hub.cmd</code>？</strong></summary>

请确认运行命令时没有附带 `-NoDesktopShortcut` 参数；若桌面被 OneDrive 重定向，脚本已通过 `[Environment]::GetFolderPath("Desktop")` 自动解析真实桌面路径。你也可以随时直接双击仓库内的 `ops\panel.cmd`，功能完全一致。
</details>

<details>
<summary><strong>2. 切换到 OAuth 2.1 模式后提示 PIN 无效怎么办？</strong></summary>

请运行 `node core/mcp-server.mjs --oauth-pin`（或桌面面板按 `6`）获取当前最新 PIN。注意每次授权通过后 PIN 会立即自动轮换，连续输错 5 次将自动锁定 5 分钟；确认 `GEMINI_PILOT_DATA_DIR` 与正在运行的服务指向同一数据目录。
</details>

<details>
<summary><strong>3. 浮窗点「刷新」提示 Edge 正在占用配置文件？</strong></summary>

首次点击「登录查额」弹出的独立 Edge 窗口登录完成后，请关闭该独立 Edge 窗口；关闭后浮窗会自动使用无头模式抓取真实余量，不再与主浏览器冲突。
</details>

<details>
<summary><strong>4. 为什么 <code>desktop_*</code> 工具提示找不到 <code>cua-driver.exe</code>？</strong></summary>

`cua-driver` 是 Windows 桌面操控的可选外部组件。若你只需要文件、代码搜索、Shell、Git、多 Agent 派活和 Chrome DevTools 功能，完全无需安装 `cua-driver`，其余核心工具均可正常使用。
</details>

---

## 更新日志

当前版本为 [**v1.3.1**](https://github.com/whishi47/gemini-pilot-hub/releases/tag/v1.3.1)。配置变化和旧任务的查看方式见[升级说明](./CHANGELOG.md#升级说明)。

---

## 许可证

本项目遵循 [GNU AGPL-3.0-only](./LICENSE) 开源协议发布。任何修改、二次分发或通过网络对外提供修改版服务的衍生项目，均须遵循 AGPL-3.0 协议公开对应源代码。
