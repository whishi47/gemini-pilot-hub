<div align="center">

<img src="./assets/logo.svg" width="96" height="96" alt="Gemini Pilot Hub Logo" />

# Gemini Pilot Hub

**本地优先的跨平台 MCP 运行时、多智能体调度中枢与 Windows 桌面额度浮窗套件**

*Windows / macOS / Linux 原生支持 · 49 个本地工具 · 零管理台极简安全 · 5 分钟本地负载门阀 · PyQt6 顶部吸附额度浮窗与原子切号*

<p>
  <a href="https://github.com/mattan/gemini-pilot-hub/releases"><img src="https://img.shields.io/badge/version-v1.0.0-2563eb?style=flat-square" alt="Version v1.0.0" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0--only-16a34a?style=flat-square" alt="License AGPL-3.0-only" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20.0.0-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node >= 20" />
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-0ea5e9?style=flat-square" alt="Cross Platform" />
  <img src="https://img.shields.io/badge/MCP%20Tools-49%20Built--in-6366f1?style=flat-square" alt="49 MCP Tools" />
</p>

<p>
  <strong>简体中文</strong> | <a href="./README_EN.md">English</a>
</p>

<p>
  <a href="#框架是如何实现的端到端分层与多-agent-协作原理">架构与实现原理</a> ·
  <a href="#快速开始3-分钟跑通">快速开始</a> ·
  <a href="#49-个内置工具完整速查表">49 工具清单</a> ·
  <a href="#windows-顶部吸附额度浮窗与多账号原子切号hudwidgetpy">额度浮窗与切号</a> ·
  <a href="#双模式鉴权secretpath--oauth-21--一次性-pin">OAuth 2.1 鉴权</a> ·
  <a href="#核心配置参考coreconfigjson">配置说明</a> ·
  <a href="./CHANGELOG.md">更新日志</a> ·
  <a href="./SECURITY.md">安全策略</a>
</p>

</div>

---

## 简介：它解决什么问题？

在浏览器或桌面客户端里使用云端 AI 对话时，模型默认被隔离在沙盒之外——无法读改本机代码、无法执行本地构建或校验脚本、无法排查浏览器 Console/Network 报错，也无法联动电脑里已经安装的其他本地 CLI 编程代理。

**Gemini Pilot Hub（v1.0.0）** 采用模块化 ESM 架构，在你的本机运行一个轻量的 **Streamable HTTP / stdio MCP 服务端**，并配套 **Windows 桌面运维面板** 与 **PyQt6 实时额度浮窗**：

- **全栈本地工程能力**：开箱提供 **49 个**带标准 MCP `annotations` 注解的本地工具，覆盖流式大文件读取、保留 BOM/CRLF 的容错改码、水漫公平配额批量检索、免 Shell 执行 Node/Python、Git 非交互读写、双栈浏览器调试、桌面 UIA 操控以及离线 OCR/模板找图。
- **多 Agent 异步协作中枢**：通过 `dispatch_agent` 统一编排本机已安装且由你手动授权的 CLI 智能体（Claude Code、Codex、Cline、OpenCode、Aider、DSH、Antigravity、Gemini CLI 或任意自定义命令），支持多任务并发等待（`any`/`all`）、增量日志流与共享 `MEMORY.md` 记忆。
- **零额外管理端口**：不开放网页后台端口，所有运维操作通过命令行、热重载 `core/config.json` 与桌面一键生成的 **`Gemini Pilot Hub.cmd`** 完成，显著缩小本地暴露面。
- **长对话防失控 + 真实额度可视**：服务端内置 5 分钟滑动窗口负载门阀（`rate-guard`）与本地检查点恢复；Windows 端提供 `hud/widget.py` 单层玻璃浮窗，紧贴 `Gemini.exe` 顶部实时展示 5 小时 / 每周真实余量并支持同盘毫秒级原子切号。
- **Antigravity 额度不够用怎么办？把Gemini官方的额度利用起来，发挥订阅套餐的最大优势。**

### 支持的客户端形态

| 客户端 | 接入方式 | 支持情况 | 说明 |
| :--- | :--- | :---: | :--- |
| **Gemini 网页版**（`gemini.google.com`） | Streamable HTTP（公网 HTTPS） | ✅ 完整支持 | 通过自定义连接器接入，支持 `SecretPath` 或 `OAuth 2.1 + PIN` |
| **Gemini 桌面端**（Windows） | Streamable HTTP（公网 HTTPS） | ✅ 完整支持 | 配套 `hud/widget.py` 顶部吸附额度条与一键切号 |
| **手机端 Gemini** | 续聊已有会话 / 手机浏览器网页版 | ✅ 支持 | 电脑端开启过的会话可在手机 App 内继续触发工具；手机新建带 MCP 会话请使用手机浏览器访问 `gemini.google.com` |
| **Claude Desktop / Cursor / VS Code / Windsurf** | 标准 `--stdio` | ✅ 完整支持 | 无需配置公网隧道，本机直接拉起 `node core/mcp-server.mjs --stdio` |

---

## 框架是如何实现的：端到端分层与多 Agent 协作原理

### 1. 五层架构全景图（从什么端到什么端）

<p align="center">
  <img src="./assets/architecture-layers.svg" alt="Gemini Pilot Hub 五层端到端架构全景图" width="100%" />
</p>

简单来说，**Gemini Pilot Hub** 打通了一条 **“云端 / IDE 对话端 ⇄ 本机安全网关 ⇄ 本机执行器与多 Agent 集群”** 的双向控制链路：

- **上游入口端（发起指令的“大脑”）**：既可以是公网上的 **Gemini 网页版 / Gemini 桌面端 / 手机端**（通过公网 HTTPS Streamable HTTP 接入），也可以是你电脑里的 **Claude Desktop / Cursor / VS Code / Windsurf**（通过零延迟 `--stdio` 管道接入）。
- **中间核心端（运行在你自己电脑上的 MCP 中枢）**：`core/daemon.mjs` 守护进程同时拉起本地 MCP HTTP 服务（默认 `127.0.0.1:28790`）、公网穿透隧道以及可选的 `hud/widget.py` 浮窗，**零额外管理后台端口**。
- **下游执行端（真正干活的“手脚与分身”）**：一边直接驱动你本机的文件系统、PowerShell/Bash、Git、Chrome 浏览器（DevTools & CUA）、Windows 桌面 UIA / 离线 WinRT OCR / 模板找图；另一边通过统一的任务调度器把复杂子任务并发派给本机已安装的其他编码 Agent（**Codex、Claude Code、WorkBuddy、Antigravity、Gemini CLI、Cline、OpenCode、Aider** 或任意自定义 CLI）。

### 2. 从哪一层到哪一层：逐层实现拆解

| 层级 | 核心职责 | 对应源码模块 | 关键实现细节 |
| :--- | :--- | :--- | :--- |
| **Layer 1：交互终端层** | 用户下达自然语言需求，由主控模型拆解计划并决定调用哪些工具 | Gemini Web / Desktop / Mobile · Cursor · Claude Desktop | 遵循标准 **MCP（Model Context Protocol）**，每个工具均携带 `readOnlyHint` / `destructiveHint` 等 `annotations` |
| **Layer 2：传输与穿透层** | 把公网 HTTPS 或本机进程管道安全桥接到本机中枢 | `core/daemon-tunnel.mjs`、`core/daemon.mjs` | 支持 **Tailscale Funnel（`*.ts.net`）**、**Cloudflare Named/Quick Tunnel**、局域网/本机直连与标准 `--stdio`；拉起隧道时自动隔离代理变量（可用 `tunnelProxy` 显式放行） |
| **Layer 3：网关、鉴权与治理层** | 挡住未授权请求、阻断越权路径、防止长对话死循环失控 | `core/server/http-entry.mjs`、`core/oauth2.mjs`、`core/security.mjs`、`core/rate-guard.mjs`、`core/server/config-store.mjs` | 1) **双鉴权**：`SecretPath` 常量时间比对防爆破，或完整 **OAuth 2.1 + PKCE S256 + 持久化一次性 PIN + 刷新令牌防重放**；<br/>2) **PathPolicy & Secret Shield**：强制 `allowedRoots` 目录边界、封禁敏感凭证文件、所有返回结果自动正则脱敏；<br/>3) **5 分钟负载门阀**：追踪调用次数/响应体积/耗时，超限自动软提示或硬熔断；<br/>4) **2 秒热重载**：修改 `config.json` 无需重启服务 |
| **Layer 4：模块化工具内核层** | 将 49 个本地工具按 8 大领域解耦注册并执行底层操作 | `core/tools/*.mjs`（8 领域 + `toolkit.mjs`）、`core/runtime/*.mjs`（5 引擎）、`core/bridge-stdio.mjs`、`core/win32-*.ps1` | 统一 `defineTool` 声明式包装器 + 异步流式大文件读 + 保留 BOM/CRLF 容错编辑 + 水漫公平配额批量检索 + `StdioMcpBridge` 桥接 DevTools/CUA + 离线 WinRT OCR 与内联 C# NCC 找图 |
| **Layer 5：多 Agent 编排与执行层** | 统一并发调度多个外部 CLI 智能体，并管理进程树与共享记忆 | `core/server/agent-dispatch.mjs`、`core/server/task-registry.mjs`、`core/server/process-utils.mjs`、`core/runtime/memory-vision.mjs` | `TaskRegistry` 维护异步子进程池、增量 `stdoutOffset`/`stderrOffset` 日志流与 `taskkill /T` 超时进程树回收；跨 Agent 共享 `MEMORY.md` 记忆 |
| **旁路增强层（Windows 专属）** | 实时展示真实配额，并提供多账号物理隔离切号 | `hud/widget.py` | 独立 PyQt6 顶部吸附浮窗，复用系统自带 Edge 无头同步 5h / 7d 真实余量，并通过 `%APPDATA%\Gemini-Pilot-Vault` 执行同盘目录原子互换切号 |

### 3. 端到端请求流转与多 Agent 协作是如何跑起来的？

<p align="center">
  <img src="./assets/multi-agent-flow.svg" alt="Gemini Pilot Hub 端到端请求流转与多 Agent 并发编排流程图" width="100%" />
</p>

一次典型的 **“Gemini 当总指挥 + 多 Agent 并行干活”** 完整链路如下：

1. **Step 01（请求进入）**：你在 Gemini 网页版或桌面端下达复杂需求（例如：“重构后端模块，同时补单测并帮我排查前端控制台报错”），主控模型通过 HTTPS 隧道发出 MCP `tools/call` 请求。
2. **Step 02（安全与门阀安检）**：请求先过 `OAuth 2.1 / SecretPath` 鉴权，再经 `PathPolicy` 校验目标工作区是否在 `allowedRoots` 内，同时由 `rate-guard` 记录 5 分钟窗口负载。
3. **Step 03（工具路由与任务池登记）**：`core/tools/index.mjs` 将请求路由到对应工具；如果是耗时命令或外部 Agent 任务，`TaskRegistry` 立刻分配 `taskId` 并放入异步后台进程池，避免阻塞公网 HTTP 连接超时。
4. **Step 04（多 Agent 并发派发 + 本机工具协同）**：
   - 主控 Gemini 可在**同一轮并发**调用 `dispatch_agent(action="run", agent="codex", ...)` 让 **Codex** 改代码，同时派发 `agent="claude"`（**Claude Code**）做架构审查、派发 `agent="workbuddy"`（**WorkBuddy** 自定义 CLI）跑专项脚本、或派发 **Antigravity / Gemini CLI** 写文档；
   - 与此同时，主控还能亲自调用 `browser_devtools` 抓取 Chrome 报错，并用 `wait_task(taskIds=[...], waitMode="all")` 一次性等待全部子 Agent 完工，按 `stdoutOffset` 增量拉取各自进度，必要时通过 `local_memory` 共享项目上下文；
   - 若某个子 Agent 卡死超时，中枢会自动按进程树强制终止，不会留下僵尸进程。
5. **Step 05（脱敏回传）**：所有执行输出在离开本机前统一经过 **Secret Shield**（自动抹除 API Key、Bearer Token、密码、私钥），超长日志自动溢出落盘至 `tmp_captures/spills/`，最后以干净的结构化 JSON-RPC 响应返回给主控 AI 汇总交付。

<details>
<summary><strong>点击展开文本版 Mermaid 架构速览（纯文本渲染备份）</strong></summary>

```mermaid
flowchart LR
    Client["L1 交互终端<br/>(Gemini Web/Desktop · Mobile · IDE stdio)"]
    Tunnel["L2 传输与穿透<br/>(Tailscale Funnel · Cloudflare · stdio)"]
    Gateway["L3 网关与安全治理<br/>(HTTP/stdio · OAuth 2.1/PIN · PathPolicy · rate-guard)"]
    Tools["L4 49 个模块化工具<br/>(File/Batch · Shell/Git · DevTools/CUA · UIA/OCR)"]
    Agents["L5 多 Agent 并发编排<br/>(Codex · Claude Code · WorkBuddy · Antigravity · Gemini CLI)"]
    HUD["Windows 旁路增强<br/>(hud/widget.py 实时额度浮窗 & 原子切号)"]

    Client --> Tunnel --> Gateway --> Tools --> Agents
    HUD -. "250ms 顶部吸附 & Vault 原子切号" .-> Client
```

</details>

---

## 核心能力全景

### 1. 代码工程、水漫公平配额批量工具与 Git（15 工具）
- **一步完成项目热身（`project_bootstrap`）**：单次调用聚合顶层目录树、Git 状态与近期提交、`package.json` 脚本、`README.md`/`AGENTS.md` 摘录以及关联记忆片段。
- **水漫公平配额批量查询（`batch_read` / `batch_outline` / `batch_search`）**：在总字符预算（默认 `12,000`）下按最大最小公平配额动态分配每个条目的预算，避免单个大文件吞光配额导致后续文件返回空内容。
- **无损精准改码与原子回滚（`edit_file` / `batch_edit` / `fs_manage`）**：自动识别并保留原文件 `UTF-8 BOM` 与 `CRLF`/`LF` 换行符；精确匹配失败时支持唯一缩进容错模糊匹配；修改前自动落盘备份，配合 `fs_manage(action="restore_backup")` 一键还原；`batch_edit` 支持跨文件预校验、失败整体回滚以及改后自动执行 `verify` 命令；删除文件默认移入回收站目录而非直接彻底抹除。
- **安全大文件与加速检索（`read_file` / `find_files` / `grep_search` / `code_outline`）**：超过 `10MB` 的文件自动切换分块流式读取防止 OOM；`grep_search` 若检测到本机安装 `ripgrep (rg)` 自动加速，未安装时无缝回退至纯 Node.js 引擎。
- **非交互 Git（`git_inspect` / `git_action`）**：强制 `GIT_TERMINAL_PROMPT=0` 防止后台卡死，写操作按动作白名单执行。

### 2. 原生脚本、UTF-8 Shell、进程治理与多 Agent 调度（15 工具）
- **免 Shell 直跑脚本（`run_script`）**：通过临时 UTF-8 文件直接运行 Node.js（`.cjs` / `.mjs`）与 Python 源码，彻底规避 Windows PowerShell 5.1 吞双引号和编码乱码。
- **防乱码 Shell 与并发校验（`run_shell` / `run_checks` / `project_diagnostics`）**：Windows 端默认以 UTF-16LE `-EncodedCommand` 执行 PowerShell（超长命令自动切换 UTF-8 BOM 临时脚本），屏蔽冗余 CLIXML 进度流；超长输出保留头部+尾部并将完整日志溢出落盘至 `tmp_captures/spills/`；超时按整棵进程树强制回收。
- **可插拔多智能体调度（`dispatch_agent` / `dispatch_antigravity` / `dispatch_gemini_cli`）**：支持 `list` 查看本机已检测/已启用代理、`run` 异步派活、`list_skills` / `read_skill` 发现并读取本地 `SKILL.md` 技能；所有代理默认关闭，由用户按需启用。
- **任务全生命周期管控（`wait_task` / `get_task_status` / `list_tasks` / `cancel_task`）**：支持单任务交互输入（`sendInput`）、增量日志偏移（`stdoutOffset`/`stderrOffset`）、多任务并发等待（`waitMode="any"|"all"`）以及进程树级取消。

### 3. 双栈浏览器控制（2 工具）
- **`browser_devtools`**：桥接 `chrome-devtools-mcp` 全量 33 个操作，自动探测本机 `9222` 远程调试端口，未找到时使用独立缓存目录（`~/.cache/gemini-pilot-hub-chrome`）拉起，遇 Profile 锁冲突自动切 `--isolated` 重试，支持快照、脚本求值、网络/控制台捕获、性能追踪与 Lighthouse。
- **`browser_cua`**：桥接 `cua-driver 0.73.1+`，模拟真实键鼠操作日常登录态浏览器，支持导航、点击、输入、下拉选择、弹窗处理、下载与文件上传。

### 4. Windows 桌面自动化与三套视觉定位（15 工具）
- **窗口与 UIA 操控（12 工具）**：支持枚举窗口、获取无障碍控件树与 `element_token`、后台静默点击（不支持时自动回退前台）、平滑拖拽、文本输入（含 `literal` 原样输入）、热键、滚动、剪贴板读写（文本/图片/文件）以及单次往返多步连招（`desktop_run_steps`）。
- **三套视觉定位引擎（3 工具）**：
  - `desktop_ocr_find`：直接调用 Windows 原生离线 **WinRT OCR**（支持中英文与 `a|b` 多关键词），不上传任何截图即可返回精确中心像素坐标并可选立即点击。
  - `desktop_find_image`：使用内联 C#（`.NET System.Drawing`）实现粗到精两阶段多尺度 **NCC 模板匹配**，零 Python/OpenCV 依赖。
  - `vision_inspect`：本地调用视觉模型解析复杂画布或花体图标，支持 `crop` 局部裁剪后自动换算回全图坐标，密钥通过临时 `curl -K` 传递避免命令行泄露。

### 5. 5 分钟本地负载门阀（2 工具）
- 详见下方 [本地负载门阀机制](#5-分钟本地负载门阀与检查点恢复)。

### 6. Windows 顶部吸附额度浮窗 + 一键桌面运维面板
- 详见下方 [额度浮窗与原子切号](#windows-顶部吸附额度浮窗与多账号原子切号hudwidgetpy) 与 [桌面运维面板](#桌面一键运维面板gemini-pilot-hubcmd)。

---

## 49 个内置工具完整速查表

> 所有 49 个工具均已声明标准 MCP `toolAnnotations`（其中 18 个纯查询工具标记 `readOnlyHint: true`，破坏性操作标记 `destructiveHint: true`）。

| 领域分类 | 工具名 | 核心能力 | 典型场景 |
| :--- | :--- | :--- | :--- |
| **负载门阀 (2)** | `load_guard_status` | 返回本地 5 分钟滑动窗口指标与当前水位（`NORMAL`/`WARN`/`COMPACT_REQUIRED`） | 长任务中途核查本地负载状态 |
| | `load_guard_recover` | 保存本地恢复检查点（`context_checkpoints/`）并重置本地门阀窗口 | 触发硬暂停后保存阶段摘要并恢复继续 |
| **文件与检索 (8)** | `list_dir` | 列出目录内容，默认跳过缓存与构建目录 | 快速浏览目录布局 |
| | `read_file` | 按行范围读取文件（`>10MB` 自动分块流式读取防 OOM） | 精确查看源码、日志或配置 |
| | `write_file` | 创建/覆写/追加写入文本文件，附 SHA-256 回执与 60s 防重复追加保护 | 生成新代码、脚本或文档 |
| | `edit_file` | 局部文本替换，自动保留 BOM 与 CRLF/LF，支持唯一缩进模糊匹配、自动备份与 `dryRun` | 精准修 Bug 与局部重构 |
| | `fs_manage` | 安全执行 `mkdir`/`copy`/`move`/`delete`/`restore_backup`（删除默认入回收站） | 整理文件或一键撤销误改 |
| | `find_files` | 按通配符递归定位文件，自动忽略 `node_modules`/`.git`/`build` 等 | 查找目标文件路径 |
| | `grep_search` | 全目录文本/正则检索（优先自动调用 `rg`，缺失时回退纯 Node），支持 `contextLines` 与 `filesOnly` | 追踪符号定义与引用 |
| | `code_outline` | 提取单文件类、函数、方法、标题与 JSON 顶层键及行号 | 阅读大文件前先看骨架省上下文 |
| **批量与快照 (5)** | `batch_read` | 单次读取最多 10 个文件或行段（水漫公平配额） | 跨文件联查减少往返 |
| | `batch_edit` | 跨文件原子批量替换（先内存全校验，失败回滚），可选改后立即跑 `verify` 命令 | 跨模块同步改动并当场验证 |
| | `batch_outline` | 单次提取最多 40 个文件的结构大纲（公平配额） | 快速建立多模块心智模型 |
| | `batch_search` | 单次合并执行最多 10 条 `grep`/`find`/`git` 只读查询 | 多关键词并发摸排 |
| | `project_bootstrap` | 一键输出项目顶层目录、Git 状态/提交、`package.json` 脚本、文档摘录与共享记忆 | 新对话首次接手仓库 |
| **Git (2)** | `git_inspect` | 只读查询 `status` / `diff_stat` / `diff` / `log` | 审查当前工作区改动与提交历史 |
| | `git_action` | 非交互执行 `add` / `commit` / `push` / `pull` / `stash` / `checkout` / `branch` | 安全提交与分支切换 |
| **执行与诊断 (5)** | `run_shell` | 执行本地 Shell（Win 下 UTF-16LE PowerShell / Unix 下 bash），支持同步与异步、超时杀树 | 执行构建命令与系统排查 |
| | `run_script` | 通过 UTF-8 临时文件直跑 Node.js（CJS/ESM）或 Python 源码，支持参数与异步 | 运行复杂数据处理或验证脚本 |
| | `run_checks` | 并发运行最多 6 条校验命令并返回紧凑通过/失败汇总 | 一次跑完语法检查与测试 |
| | `project_diagnostics` | 自动识别并运行 `tsc --noEmit`、`eslint` 或 `node --check` 汇总报错行 | 改码后静态体检 |
| | `manage_process` | 查端口监听（`list_ports`）、WMI 脱离拉起后台服务（`start_detached`）、按 PID 终止、安全清理 | 管理本地常驻服务与排查端口占用 |
| **多 Agent、任务与记忆 (10)** | `dispatch_agent` | 列出/调用本机已启用的 CLI Agent（含 8 大预设 + 自定义）以及本地 `SKILL.md` 技能 | 把重型编码任务委派给 Codex / Claude 等 |
| | `dispatch_antigravity` | 异步派活给本机 `agy.exe`，自动处理模型后缀与 `--effort` 冲突、Win10 沙箱回退与代理注入 | 复杂多步本地自动化与重构 |
| | `dispatch_gemini_cli` | 异步派活给 `@google/gemini-cli`，自动识别 OAuth/API Key 并解包 `.cmd` 直跑 JS 入口 | 仓库文档分析与独立草稿生成 |
| | `wait_task` | 等待单个或多个（`any`/`all`）异步任务完成，支持增量日志偏移与 `sendInput` | 等待后台构建或 Agent 跑完 |
| | `get_task_status` | 查询异步任务实时状态与增量标准输出/错误（支持本地日志智能压缩） | 追踪长耗时后台任务 |
| | `list_tasks` | 按开始时间降序查看近期任务，支持按 `status` / `prefix` / `limit` 过滤 | 总览所有异步任务 |
| | `cancel_task` | 终止运行中的后台任务并清理其整棵子进程树 | 及时叫停卡死或跑偏任务 |
| | `local_memory` | 读写/检索本机共享 `MEMORY.md` + `MEMORY.gemini.md`（默认限量读防撑爆上下文） | 跨端跨会话保持项目约定 |
| | `list_antigravity_conversations` | 列出本机 Antigravity 历史会话 ID 与更新时间 | 检索历史会话记录 |
| | `read_conversation_transcript` | 尾部低内存读取指定 Antigravity 会话最新记录 | 续接中断的上下文 |
| **浏览器自动化 (2)** | `browser_devtools` | 桥接 `chrome-devtools-mcp` 全量 33 动作（DOM/JS/Console/Network/性能/Lighthouse） | 前端深度调试与自动化测试 |
| | `browser_cua` | 桥接 `cua-driver` 拟人操控本地浏览器（含文件上传与弹窗处理） | 操作日常已登录网页 |
| **桌面与视觉自动化 (15)** | `desktop_list_windows` | 枚举桌面顶层窗口，返回 `pid`、`window_id`、标题与坐标尺寸 | 定位目标软件窗口 |
| | `desktop_get_window_state` | 读取目标窗口 UIA 控件树（返回 `element_token`）与可选截图 | 识别桌面应用按钮与输入框 |
| | `desktop_get_desktop_state` | 捕获主屏完整截图用于视觉定位 | 获取桌面全局画面 |
| | `desktop_bring_to_front` | 激活并将目标窗口置前 | 切换当前前台焦点窗口 |
| | `desktop_click` | 按 `element_token` 或像素坐标点击（优先后台静默，不可用时可切前台） | 点击桌面控件或画布坐标 |
| | `desktop_type_text` | 向指定控件、窗口坐标或当前焦点窗口输入文本（支持 `literal`） | 自动填表与输入指令 |
| | `desktop_hotkey` | 发送单键或组合快捷键（如 `ctrl+c`、`alt+f4`） | 触发快捷键与关闭弹窗 |
| | `desktop_scroll` | 在指定窗口或坐标位置上下左右滚动 | 浏览长列表与文档 |
| | `desktop_drag` | 执行按住-拖拽-释放鼠标手势 | 拖拽滑块、画布或界面元素 |
| | `desktop_clipboard` | 读写 Windows 系统剪贴板（支持文本、本地图片路径与文件路径） | 跨软件传递文本或素材 |
| | `desktop_run_steps` | 单次请求连续执行最多 32 步 GUI 动作并可选末尾观测 UIA 状态 | 降低网络延迟批量执行操作 |
| | `desktop_window_control` | 扩展控制：改窗体尺寸、启停应用、菜单调用、光标缩放、驱动体检与录制回放 | 精细化窗口与进程操控 |
| | `desktop_ocr_find` | Windows 离线 WinRT OCR（中英文），返回匹配文本精确中心坐标并可选立即点击 | 无 UIA 控件树的文字按钮定位 |
| | `desktop_find_image` | 本地内联 C# 多尺度 NCC 模板找图，零 Python/OpenCV 依赖，可选立即点击 | 固定图标、红点与自绘按钮定位 |
| | `vision_inspect` | 本地视觉模型识图并换算真实像素坐标，支持 `crop` 区域裁剪与可选自动点击 | 识别花体字、复杂图形或游戏界面 |

---

## 5 分钟本地负载门阀与检查点恢复

为了防止 AI 在长轮次工具调用中不断拉取大段文本导致客户端卡死或上下文崩溃，`core/rate-guard.mjs` 在本地维护了一个 **5 分钟滑动窗口**（注意：这是本机统计的近似负载信号，`load_guard_status` 明确标记 `localOnly: true`，不代表模型云端真实 Token 百分比）：

| 档位 | 默认触发阈值（可在 `core/config.json -> loadGuard` 调整） | 系统行为 |
| :--- | :--- | :--- |
| **`WARN`（软预警）** | 窗口内调用 ≥ `12` 次，或输入 ≥ `96,000` 字符，或响应 ≥ `80,000` 字符，或写入 ≥ `48,000` 字节，或单次耗时 ≥ `45s` | 工具正常执行，在响应末尾附加阶段性汇总提醒 |
| **`COMPACT_REQUIRED`（硬暂停）** | 窗口内调用 ≥ `16` 次，或输入 ≥ `160,000` 字符，或响应 ≥ `110,000` 字符，或写入 ≥ `96,000` 字节，或窗口持续 ≥ `600s` | 拦截后续会继续膨胀上下文的工具调用，仅放行 `load_guard_status` 与 `load_guard_recover` |

**标准恢复流程**：触发硬暂停后，调用 `load_guard_recover(action="checkpoint_and_reset", summary="当前进展摘要")`，系统会将当前进展与近期调用快照写入 `context_checkpoints/` 并清空本地窗口，同时不会删除或篡改云端对话历史。

---

## 快速开始（3 分钟跑通）

### 前置环境

- **必需**：[Node.js 20+](https://nodejs.org/)（支持 Windows / macOS / Linux）
- **公网穿透（远程接入 Gemini Web/Desktop 时二选一）**：
  - [Tailscale](https://tailscale.com/)（推荐，使用 `--tailscale` 获得免费永久 `*.ts.net` HTTPS，无需购买域名）
  - 或 `cloudflared`（放入 `core/bin/cloudflared.exe` 或加入 `PATH`，支持临时快速隧道与自有域名命名隧道）
- **可选组件**：
  - **Python 3.10+**：仅在启用 Windows 顶部吸附额度浮窗（`hud/widget.py`）或使用 `run_script(runtime="python")` 时需要
  - **`cua-driver 0.73.1+`**：仅在使用 Windows 桌面 GUI / `browser_cua` 工具时需要（默认路径 `%LOCALAPPDATA%\Programs\Cua\cua-driver\bin\cua-driver.exe`）
  - **`GEMINI_API_KEY`**：仅在使用 `vision_inspect` 或以 API Key 模式运行 `dispatch_gemini_cli` 时需要

---

### 方式一：Windows 一键安装（推荐，自动生成桌面运维 `.cmd`）

```powershell
git clone https://github.com/mattan/gemini-pilot-hub.git
cd gemini-pilot-hub

# 一键安装依赖、生成强随机 core/config.json、扫描本机 CLI 智能体
# 并默认在当前用户桌面自动生成运维快捷入口「Gemini Pilot Hub.cmd」
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup.ps1 -AllowedRoots @("D:\projects")

# 如需同时注册开机交互式自启任务（GeminiPilotDaemon，运行在真实桌面 WinSta0\Default），追加 -RegisterTask：
# powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup.ps1 -AllowedRoots @("D:\projects") -RegisterTask

# 如需在安装时启用已检测到的本地 Agent（例如 codex 与 claude）：
# powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup.ps1 -ScanAgents -EnableAgents codex,claude

# 如不希望在桌面创建快捷 .cmd，可追加 -NoDesktopShortcut：
# powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup.ps1 -NoDesktopShortcut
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
git clone https://github.com/mattan/gemini-pilot-hub.git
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
3. 守护进程会自动探测你的 `*.ts.net` 域名，将完整接入地址写入 `core/current-public-url.txt`，并自动对外网 `/health` 做连通性自检。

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

## 核心配置参考（`core/config.json`）

完整示例见 [`core/config.example.json`](./core/config.example.json)。大多数配置修改后 **2 秒内自动热重载**（端口与监听地址变更需重启服务）：

| 配置键 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `host` / `port` | `"127.0.0.1"` / `28790` | 本机 HTTP 监听地址与端口 |
| `authMode` | `"legacy"` | `"legacy"`（SecretPath 直连）或 `"oauth2"`（OAuth 2.1 + PIN） |
| `secretPath` / `requireBearerHeader` | 随机 32 位 hex / `false` | Legacy 模式的私密路径与可选 Bearer 二次校验 |
| `oauthRotateRefreshTokens` | `false` | 设为 `true` 时每次 `refresh_token` 刷新自动轮换并作废旧令牌 |
| `allowAllPaths` / `allowedRoots` | `false` / `[USER_HOME]` | 文件系统访问根目录白名单（强制 `realpathSync` 防软链逃逸） |
| `sensitivePathGuard` / `blockedPaths` | `true` / `[]` | 敏感文件黑名单保护与自定义额外屏蔽路径 |
| `secretShield` | `true` | 自动识别并脱敏工具输出中的 API Key、Token 与私钥 |
| `readOnlyMode` / `disableShell` | `false` / `false` | 实时热切换全局只读模式与禁用 Shell/脚本执行 |
| `tunnelMode` / `publicDomain` / `tunnelProxy` | `""` / `""` / `""` | 默认穿透模式、自有域名与可选 Cloudflare 代理地址 |
| `hudWidget` / `pythonPath` | `false` / `""` | 是否由守护进程自动托管 `hud/widget.py` 及自定义 Python 路径 |
| `preventSleep` | `true` | 服务运行时阻止系统空闲休眠（Win/macOS/Linux 三端适配） |
| `maxOutputChars` | `24000` | 单次命令输出回传上限（超长内容自动保头尾并全文落盘） |
| `loadGuard` | 见示例文件 | 5 分钟本地滑动窗口软/硬阈值与批量读取默认字符预算 |

---

## 安全边界与合规说明

### 多层本地防线
1. **目录边界与防逃逸**：默认 `allowAllPaths: false`，所有文件读写、批量操作与浏览器上传均经过 `PathPolicy` 与 `fs.realpathSync` 校验，阻断 `..` 路径穿越、符号链接与 Windows Junction 逃逸。
2. **敏感路径硬黑名单**：默认禁止 AI 读取或修改 `config.json`、`oauth-state.json`、`hud-accounts.json`、`usage-profiles/`、`Gemini-Pilot-Vault/`、`.ssh/`、`.aws/`、浏览器 Cookie/Login Data 等高敏文件。
3. **Secret Shield 输出脱敏**：自动检测返回文本中的常见密钥格式并替换为脱敏标记，避免无意间把本机凭据回传至云端对话。
4. **单行 JSONL 审计与 SHA-256 写入回执**：全部工具调用记录脱敏写入审计日志；`write_file` 与 `edit_file` 自动记录内容摘要并支持 60 秒内防网络重试重复追加。
5. **零网页后台端口**：不监听多余管理端口，消除本地横向越权与 CSRF 风险。

### 账号与使用合规
- 本项目仅通过官方标准 MCP 协议、官方未修改本地 CLI 及用户自行申请的正规 API Key 运行，**不逆向客户端、不窃取或转发官方 OAuth 凭证、不提供裸模型反代**。
- 本项目面向**个人单机开发与效率自用**，请勿将其改造为多人共享账号池、公开代理服务或用于违反第三方平台条款的自动化行为。

---

## 仓库目录结构

```text
gemini-pilot-hub/
├── core/
│   ├── mcp-server.mjs          极薄入口（HTTP / stdio / --oauth-pin）
│   ├── daemon.mjs              守护进程（MCP 子进程、防休眠、隧道与 HUD 托管）
│   ├── daemon-tunnel.mjs       Tailscale Funnel / Cloudflare Named & Quick 控制器
│   ├── oauth2.mjs              OAuth 2.1 + PKCE + 持久化一次性 PIN 网关
│   ├── security.mjs            SecretMasker / PathPolicy / AuditTrail / ReceiptLedger
│   ├── rate-guard.mjs          5 分钟滑动窗口负载门阀
│   ├── logger.mjs              按天滚动日志器
│   ├── bridge-stdio.mjs        公共 Stdio MCP 桥接基类
│   ├── bridge-cua.mjs          Windows 桌面与浏览器 CUA 桥接
│   ├── bridge-devtools.mjs     Chrome DevTools 桥接（33 动作）
│   ├── win32-ocr.ps1           Windows 离线 WinRT OCR 脚本
│   ├── win32-match.ps1         Windows 内联 C# 多尺度 NCC 模板找图脚本
│   ├── config.example.json     完整配置示例
│   ├── tunnel-config.example.yml  Cloudflare Named Tunnel 配置示例
│   ├── server/                 配置热重载、任务注册表、进程工具、大文件读取、Agent 派发、HTTP 网关
│   ├── runtime/                文件、检索、批量公平配额、执行诊断、记忆与视觉引擎
│   └── tools/                  49 个工具的 8 领域声明式注册模块 + 统一包装器
├── hud/
│   ├── widget.py               Windows PyQt6 顶部吸附额度浮窗与原子切号器
│   └── requirements.txt        浮窗 Python 依赖清单
├── ops/
│   ├── panel.cmd               Windows 交互式运维面板（GBK + CRLF）
│   ├── status.ps1              查看运行状态、端点与日志
│   ├── restart.ps1 / stop.ps1  安全重启与停止服务
│   ├── logs.ps1                查看今日守护与错误日志
│   ├── watchdog.ps1            健康巡检看门狗
│   └── register-autostart.ps1  注册 Windows 开机自启计划任务
├── scripts/
│   ├── setup.ps1 / setup.sh    跨平台初始化脚本（Windows 默认生成桌面 .cmd）
│   ├── start.sh                macOS / Linux 交互启动器
│   └── verify.mjs              隔离端口端到端验收脚本
├── tests/
│   └── core.test.mjs           核心引擎、安全、OAuth 2.1（含刷新防重放）与门阀单元测试
├── assets/
│   ├── logo.svg                    项目图标
│   ├── architecture-layers.svg     五层端到端架构全景图（中文 SVG）
│   ├── architecture-layers-en.svg  五层端到端架构全景图（英文 SVG）
│   ├── multi-agent-flow.svg        端到端请求流转与多 Agent 编排图（中文 SVG）
│   └── multi-agent-flow-en.svg     端到端请求流转与多 Agent 编排图（英文 SVG）
├── README.md                       中文完整文档
├── README_EN.md                    English Documentation
├── CHANGELOG.md                    版本变更记录
├── SECURITY.md                     安全漏洞披露策略
└── LICENSE                         AGPL-3.0-only 开源许可证
```

---

## 测试与质量验收

```powershell
# 1. 运行核心单元测试（8 项用例，使用 Node 内置 node:test，零额外测试依赖）
npm test

# 2. 在隔离临时端口（28990）运行端到端实测（5 项核心断言）
npm run verify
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

## 许可证

本项目遵循 [GNU AGPL-3.0-only](./LICENSE) 开源协议发布。任何修改、二次分发或通过网络对外提供修改版服务的衍生项目，均须遵循 AGPL-3.0 协议公开对应源代码。
