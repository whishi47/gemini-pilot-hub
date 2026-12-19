// Gemini Pilot Hub - 模块化 MCP 运行时。
// SPDX-License-Identifier: AGPL-3.0-only
import { getAppContext } from "../server/app-context.mjs";
import { defineTool, replyError, replyJson, replyText } from "./toolkit.mjs";

/** 简报只返回任务状态和累计字符数，避免回传日志、推进读取游标或额外执行 Git。 */
function taskSummary(task) {
  return {
    id: task.id, status: task.status, exitCode: task.exitCode,
    startedAt: task.startedAt, finishedAt: task.finishedAt,
    cleanupPending: task.cleanupPending, cleanupConfirmed: task.cleanupConfirmed,
    stdoutTotalChars: task.stdoutTotalChars ?? task.stdoutTail?.length ?? 0,
    stderrTotalChars: task.stderrTotalChars ?? task.stderrTail?.length ?? 0
  };
}

/** 注册本地 Agent 派发、任务跟踪与记忆工具，按当前请求身份读取任务。 */
export function registerAgentTools(server) {
  const ctx = getAppContext();
  const {
    fs, path, z, discoverProxyEndpoint, condenseLogText, accessSharedMemory, TASKS_DIR, BRAIN_DIR, runCapturedCommand, DEFAULT_WORKSPACE, recordAudit, resolveAllowedPath, readTrailingLines, tasks, taskProcesses, activeTaskCancels, isKnownTaskId, reapStaleTask, fetchTask, canUseWindowsSandbox, readCurrentConfig, mergeEnvironmentPath, resolveShimTarget, assembleAgentRegistry, collectSkillCatalog, expandAgentArguments, dispatchAntigravityJob, dispatchGeminiCliJob, sliceNewOutput, startAsyncJob
  } = ctx;
  const config = ctx.configProxy;
  const updateState = ctx.updateStateProxy;
  const summaryOnly = z.boolean().default(false).describe("仅返回状态、时间和累计输出字符数，优先于 raw，不返回日志或游标");
  defineTool(server, {
    name: "list_antigravity_conversations",
    description: "列出本机保存的 Antigravity 会话。",
    inputSchema:
      {
        limit: z.number().int().min(1).max(50).optional().default(20)
      },
    run: async ({ limit }) => {
        recordAudit("list_antigravity_conversations", { limit });
        if (!fs.existsSync(BRAIN_DIR)) {
          return replyError("list_antigravity_conversations", `Brain dir 不存在: ${BRAIN_DIR}`);
        }
        const dirs = fs.readdirSync(BRAIN_DIR, { withFileTypes: true })
          .filter((d) => d.isDirectory() && /^[0-9a-f-]{36}$/i.test(d.name))
          .map((d) => {
            const full = path.join(BRAIN_DIR, d.name);
            const stat = fs.statSync(full);
            const hasTranscript = fs.existsSync(path.join(full, ".system_generated", "logs", "transcript.jsonl"));
            return { id: d.name, updatedAt: stat.mtime.toISOString(), hasTranscript };
          })
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .slice(0, limit);
        return replyJson(dirs);
      }
  });

  defineTool(server, {
    name: "read_conversation_transcript",
    description: "读取指定 Antigravity 会话的记录。",
    inputSchema:
      {
        conversationId: z.string().describe("会话标识"),
        tailLines: z.number().int().min(1).max(60).optional().default(15)
      },
    run: async ({ conversationId, tailLines }) => {
        recordAudit("read_conversation_transcript", { conversationId, tailLines });
        if (!isKnownTaskId(conversationId)) {
          return replyError("read_conversation_transcript", `无效的conversationId: ${conversationId}`);
        }
        const p = path.join(BRAIN_DIR, conversationId, ".system_generated", "logs", "transcript.jsonl");
        if (!fs.existsSync(p)) {
          return replyError("read_conversation_transcript", `Transcript 不存在: ${p}`);
        }
        const lines = readTrailingLines(p, tailLines);
        const joined = lines.join("\n");
        const out = joined.length > config.maxOutputChars ? joined.slice(-config.maxOutputChars) : joined;
        return replyText(out);
      }
  });

  defineTool(server, {
    name: "dispatch_antigravity",
    description: "异步派活给 Antigravity，适合复杂 GUI 与编码任务。",
    inputSchema:
      {
        prompt: z.string().describe("任务指令"),
        workspaceDir: z.string().optional().default(DEFAULT_WORKSPACE).describe("工作目录"),
        tier: z.enum(["standard", "heavy"]).optional().default("standard").describe("任务档位"),
        model: z.string().optional().describe("模型名称"),
        mode: z.enum(["plan", "accept-edits", "auto"]).optional().default(canUseWindowsSandbox() ? "auto" : "accept-edits").describe("运行模式"),
        effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional().describe("推理强度"),
        fullPermissions: z.boolean().optional().default(true).describe("是否完全授权"),
        conversationId: z.string().optional().describe("会话标识"),
        timeoutSec: z.number().int().min(30).max(1800).optional().default(600).describe("超时秒数")
      },
    run: async ({ prompt, workspaceDir, tier, model, mode, effort, fullPermissions, conversationId, timeoutSec }) => {
        const liveCfg = readCurrentConfig();
        // 专用工具同样服从管理员对本地 Agent 的选择。
        if (!ctx.isBuiltinAgentEnabled("agy", liveCfg)) { return replyError("dispatch_antigravity", "Antigravity 已禁用。"); }
        const resolvedDir = resolveAllowedPath(workspaceDir);
        recordAudit("dispatch_antigravity", { workspaceDir: resolvedDir, tier, model: model || "(cfg)", mode, effort: effort || null, conversationId, timeoutSec, prompt: prompt.slice(0, 200) });
        return await dispatchAntigravityJob({ prompt, workspaceDir: resolvedDir, tier, model, mode, effort, fullPermissions, conversationId, timeoutSec, liveCfg });
      }
  });

  defineTool(server, {
    name: "dispatch_gemini_cli",
    description: "异步派活给 Gemini CLI，支持 OAuth 与 API Key。",
    inputSchema:
      {
        prompt: z.string().describe("任务指令"),
        workspaceDir: z.string().optional().default(DEFAULT_WORKSPACE),
        model: z.string().optional().describe("模型名称"),
        timeoutSec: z.number().int().min(15).max(900).optional().default(180).describe("超时秒数")
      },
    run: async ({ prompt, workspaceDir, model, timeoutSec }) => {
        const liveCfg = readCurrentConfig();
        // 关闭后不探测 CLI 凭据，也不启动外部进程。
        if (!ctx.isBuiltinAgentEnabled("gemini", liveCfg)) { return replyError("dispatch_gemini_cli", "Gemini CLI 已禁用。"); }
        const resolvedDir = resolveAllowedPath(workspaceDir);
        recordAudit("dispatch_gemini_cli", { workspaceDir: resolvedDir, model: model || liveCfg.geminiCliDefaultModel || "(cli-default)", timeoutSec, prompt: prompt.slice(0, 200) });
        return await dispatchGeminiCliJob({ prompt, workspaceDir: resolvedDir, model, timeoutSec, liveCfg });
      }
  });

  defineTool(server, {
    name: "dispatch_agent",
    description: "将任务派发给用户启用的本地 Agent。",
    inputSchema:
      {
        action: z.enum(["list", "run", "list_skills", "read_skill"]).default("list").describe("操作类型"),
        agent: z.string().optional().describe("Agent 标识"),
        source: z.string().optional().describe("同名技能所在来源目录"),
        prompt: z.string().optional().describe("任务指令"),
        workspaceDir: z.string().optional().default(DEFAULT_WORKSPACE).describe("工作目录"),
        model: z.string().optional().describe("模型名称"),
        timeoutSec: z.number().int().min(15).max(1800).optional().describe("超时秒数"),
        extraArgs: z.array(z.string()).max(12).optional().describe("附加参数")
      },
    run: async ({ action, agent, source, prompt, workspaceDir, model, timeoutSec, extraArgs }) => {
        if (action === "list_skills" || action === "read_skill") {
          const skills = collectSkillCatalog(readCurrentConfig());
          if (action === "list_skills") {
            recordAudit("dispatch_agent", { action, count: skills.length });
            return replyJson({ ok: true, count: skills.length, skills: skills.map(({ name, description, source, path: p }) => ({ name, description, source, path: p })) });
          }
          const wanted = String(agent || prompt || "").trim().toLowerCase();
          recordAudit("dispatch_agent", { action, skill: wanted });
          const candidates = skills.filter((skill) => !source || skill.source === source);
          const exact = candidates.filter((skill) => skill.name.toLowerCase() === wanted);
          const matches = exact.length ? exact : candidates.filter((skill) => skill.name.toLowerCase().includes(wanted));
          // 同名技能不能按目录先后顺序猜测调用目标。
          if (wanted && matches.length > 1) {
            return replyError("dispatch_agent", "匹配到多个技能，请指定完整名称和 source");
          }
          const hit = wanted && matches[0];
          if (!hit) {
            return replyError("dispatch_agent", `Skill '${wanted}' 不存在. Call dispatch_agent(action='list_skills') first.`);
          }
          const body = fs.readFileSync(hit.path, "utf8");
          const cap = 16000;
          return replyText(`Skill: ${hit.name}\nPath: ${hit.path}\n\n${body.length > cap ? body.slice(0, cap) + "\n...[truncated; use read_file for the rest]" : body}`);
        }
        const { liveCfg, entries } = assembleAgentRegistry();
        if (action === "list") {
          recordAudit("dispatch_agent", { action: "list" });
          const enabledAgents = [];
          const detectedNotEnabled = [];
          const notInstalled = [];
          for (const a of Object.values(entries)) {
            const summary = {
              id: a.id,
              label: a.label,
              description: a.description,
              installed: a.installed,
              custom: a.custom,
              command: a.resolvedCommand || a.command,
              defaultModel: a.defaultModel || "(cli default)",
              timeoutSec: a.timeoutSec
            };
            if (a.enabled) enabledAgents.push(summary);
            else if (a.installed) detectedNotEnabled.push(summary);
            else notInstalled.push({ id: a.id, label: a.label });
          }
          return replyJson({
                ok: true,
                enabledAgents,
                detectedNotEnabled,
                notInstalled,
                hint: "Users choose which local CLI agents to enable via config.json ('agents.<id>.enabled = true') or by running scripts/setup.ps1 -EnableAgents <ids>. Any custom CLI can also be added under config.json -> agents."
              });
        }
  
        const agentId = String(agent || "").trim();
        if (!agentId) {
          return replyError("dispatch_agent", "agent is required when action='run'. Call dispatch_agent(action='list') first.");
        }
        if (!prompt || !prompt.trim()) {
          return replyError("dispatch_agent", "prompt is required when action='run'.");
        }
        const entry = entries[agentId];
        if (!entry) {
          const known = Object.keys(entries).join(", ");
          return replyError("dispatch_agent", `Unknown agent '${agentId}'. Available IDs: ${known}. Add custom agents under config.json -> agents.`);
        }
        if (!entry.enabled) {
          return {
            content: [{
              type: "text",
              text: `Agent '${agentId}' (${entry.label}) is currently disabled in config.json (installed=${entry.installed}). Enable it by setting agents.${agentId}.enabled = true in config.json or running scripts/setup.ps1 -EnableAgents ${agentId}.`
            }],
            isError: true
          };
        }
  
        const resolvedDir = resolveAllowedPath(workspaceDir);
        const effectiveTimeout = timeoutSec || entry.timeoutSec || 300;
        const resolvedModel = (model && model.trim()) || entry.defaultModel || "";
        recordAudit("dispatch_agent", { action: "run", agent: agentId, workspaceDir: resolvedDir, model: resolvedModel || "(default)", timeoutSec: effectiveTimeout, prompt: prompt.slice(0, 200) });
  
        if (entry.builtinRunner === "agy") {
          return await dispatchAntigravityJob({ prompt, workspaceDir: resolvedDir, model: resolvedModel || undefined, timeoutSec: effectiveTimeout, liveCfg, agyBinOverride: entry.command, envOverride: entry.env });
        }
        if (entry.builtinRunner === "gemini") {
          return await dispatchGeminiCliJob({ prompt, workspaceDir: resolvedDir, model: resolvedModel || undefined, timeoutSec: effectiveTimeout, liveCfg, binOverride: entry.command, envOverride: entry.env });
        }
  
        if (!entry.resolvedCommand) {
          return {
            content: [{ type: "text", text: `Agent '${agentId}' executable 不存在 (${entry.command}). Install it or set agents.${agentId}.command in config.json.` }],
            isError: true
          };
        }
  
        const target = resolveShimTarget(entry.resolvedCommand);
        const callerExtra = (entry.allowExtraArgs && Array.isArray(extraArgs)) ? extraArgs : [];
        const isRawCmdShim = target.unwrapped === "direct" && /\.(cmd|bat)$/i.test(target.exe);
        // cmd.exe 无法承载换行且会破坏引号，仅对无法包装的批处理脚本做净化
        const safePrompt = isRawCmdShim ? prompt.replace(/\r?\n+/g, " ").replace(/"/g, "'") : prompt;
        const finalArgs = expandAgentArguments(entry.args, {
          prompt: safePrompt,
          cwd: resolvedDir,
          model: resolvedModel,
          modelFlag: entry.modelFlag,
          extraArgs: [...entry.extraArgs, ...callerExtra]
        });
  
        const childEnv = { ...process.env, ...(target.env || {}) };
        if (entry.injectProxy) {
          const proxy = await discoverProxyEndpoint();
          if (proxy && !childEnv.HTTPS_PROXY) childEnv.HTTPS_PROXY = proxy;
          if (proxy && !childEnv.HTTP_PROXY) childEnv.HTTP_PROXY = proxy;
        }
        for (const k of entry.stripEnv) delete childEnv[k];
        for (const [k, v] of Object.entries(entry.env)) {
          if (v !== undefined && v !== null) childEnv[k] = String(v);
        }
        { const pk = Object.keys(childEnv).find((k) => k.toLowerCase() === "path") || "PATH"; childEnv[pk] = mergeEnvironmentPath(childEnv[pk] || ""); }
  
        const safePrefix = `ag_${agentId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "cli"}`;
        const task = startAsyncJob({
          prefix: safePrefix,
          exe: target.exe,
          args: [...target.argsPrefix, ...finalArgs],
          cwd: resolvedDir,
          label: `[${agentId}${resolvedModel ? `:${resolvedModel}` : ""}] ${prompt.slice(0, 85)}`,
          shell: false,
          env: childEnv,
          replaceEnv: true,
          timeoutMs: effectiveTimeout * 1000
        });
        return replyJson({
              taskId: task.id,
              agent: agentId,
              label: entry.label,
              status: "running",
              model: resolvedModel || "(cli default)",
              timeoutSec: effectiveTimeout,
              unwrappedMode: target.unwrapped,
              ...(isRawCmdShim && safePrompt !== prompt ? { promptSanitized: "Newlines/double quotes were flattened because this agent is launched through a .cmd shim." } : {}),
              workspaceDir: resolvedDir,
              tip: "Call wait_task(taskId) or get_task_status(taskId) to inspect progress/output."
            });
      }
  });

  defineTool(server, {
    name: "get_task_status",
    description: "查询异步任务状态与增量输出。",
    inputSchema:
      {
        taskId: z.string().describe("任务标识"),
        summaryOnly,
        raw: z.boolean().optional().default(false).describe("原始输出"),
        stdoutOffset: z.number().int().min(0).optional().default(0).describe("标准输出偏移"),
        stderrOffset: z.number().int().min(0).optional().default(0).describe("标准错误偏移")
      },
    run: async ({ taskId, raw, summaryOnly, stdoutOffset, stderrOffset }) => {
        recordAudit("get_task_status", { taskId, raw, summaryOnly, stdoutOffset, stderrOffset });
        const task = fetchTask(taskId);
        if (!task) return replyError("get_task_status", `Task 不存在: ${taskId}`);
        // 轮询状态不触发日志压缩或 Git 工作区检查。
        if (summaryOnly) { return replyJson(taskSummary(task)); }
        const outSlice = sliceNewOutput(task.stdoutTail, task.stdoutTotalChars, stdoutOffset);
        const errSlice = sliceNewOutput(task.stderrTail, task.stderrTotalChars, stderrOffset);
        const outRaw = outSlice.text || (stdoutOffset > 0 ? "" : "(no stdout yet)");
        const errRaw = errSlice.text || "";
        const outCompact = raw || stdoutOffset > 0 ? { compacted: false, text: outRaw } : condenseLogText(outRaw, { maxChars: 6000 });
        const errCompact = raw || stderrOffset > 0 ? { compacted: false, text: errRaw } : condenseLogText(errRaw, { maxChars: 3000 });
  
        let gitChanges = null;
        if (task.status !== "running" && task.cwd && fs.existsSync(path.join(task.cwd, ".git"))) {
          try {
            const { stdout } = await runCapturedCommand("git", ["-C", task.cwd, "status", "--short"], { timeout: 5000 });
            const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
            gitChanges = lines.length ? lines.slice(0, 20) : [];
          } catch {}
        }
  
        return replyJson({
              id: task.id,
              status: task.status,
              cwd: task.cwd,
              startedAt: task.startedAt,
              finishedAt: task.finishedAt,
              exitCode: task.exitCode,
              cleanupPending: task.cleanupPending,
              cleanupConfirmed: task.cleanupConfirmed,
              nextStdoutOffset: outSlice.nextOffset,
              nextStderrOffset: errSlice.nextOffset,
              compacted: Boolean(outCompact.compacted || errCompact.compacted),
              ...(outCompact.compacted || errCompact.compacted ? { fullLogHint: `Full uncompacted record saved in tasks/${task.id}.json (or call get_task_status with raw=true).` } : {}),
              ...(gitChanges !== null ? { gitChanges } : {}),
              output: outCompact.text,
              errors: errCompact.text
            });
      }
  });

  defineTool(server, {
    name: "list_tasks",
    description: "列出近期异步任务并支持筛选。",
    inputSchema:
      {
        limit: z.number().int().min(1).max(100).optional().default(20).describe("数量上限"),
        status: z.enum(["all", "running", "done", "failed", "cancelled", "timeout", "orphaned"]).optional().default("all").describe("状态过滤"),
        prefix: z.string().optional().describe("前缀")
      },
    run: async ({ limit, status, prefix }) => {
        recordAudit("list_tasks", { limit, status, prefix: prefix || null });
        const normPrefix = prefix ? prefix.trim().toLowerCase() : "";
        const records = [];
        for (const f of fs.readdirSync(TASKS_DIR)) {
          if (!f.endsWith(".json")) continue;
          const full = path.join(TASKS_DIR, f);
          try {
            const stat = fs.statSync(full);
            const diskTask = JSON.parse(fs.readFileSync(full, "utf8"));
            const liveTask = fetchTask(diskTask.id);
            // 任务归属与单项查询保持一致。
            if (!liveTask) { continue; }
            if (status !== "all" && liveTask.status !== status) continue;
            if (normPrefix) {
              const idLower = String(liveTask.id || "").toLowerCase();
              const agentLower = String(liveTask.agent || "").toLowerCase();
              if (
                !idLower.startsWith(`${normPrefix}_`) &&
                !idLower.startsWith(normPrefix) &&
                !idLower.startsWith(`ag_${normPrefix}`) &&
                agentLower !== normPrefix
              ) continue;
            }
            const sortTs = Date.parse(liveTask.startedAt || "") || stat.mtimeMs || 0;
            records.push({ sortTs, task: liveTask });
          } catch {}
        }
        records.sort((a, b) => b.sortTs - a.sortTs);
        const summary = records.slice(0, limit).map(({ task: t }) => ({
          id: t.id,
          status: t.status,
          exitCode: t.exitCode ?? null,
          startedAt: t.startedAt,
          finishedAt: t.finishedAt ?? null,
          cwd: t.cwd,
          label: t.label
        }));
        return replyJson(summary);
      }
  });

  defineTool(server, {
    name: "cancel_task",
    description: "取消正在运行的异步任务。",
    inputSchema:
      {
        taskId: z.string().describe("任务标识")
      },
    run: async ({ taskId }) => {
        recordAudit("cancel_task", { taskId });
        const task = fetchTask(taskId);
        if (!task) {
          return replyError("cancel_task", `Task 不存在: ${taskId}`);
        }
        if (task.status !== "running") {
          return replyJson({ ok: true, id: task.id, status: task.status, note: "Task is not running." });
        }
  
        const cancel = activeTaskCancels.get(taskId);
        const failure = (code, message) => {
          const error = {ok:false, id:taskId, status:fetchTask(taskId)?.status || "unknown", killed:false, code, message};
          return {...replyJson(error), isError:true, structuredContent:{ok:false, status:409, code, message}};
        };
        // 磁盘记录只可用于查询，不能凭历史 PID 终止其他实例的进程。
        if (typeof cancel !== "function") {
          return failure("NOT_OWNER", "当前实例没有任务控制权，请通过创建任务的实例取消");
        }
        let result;
        try {
          result = await cancel();
        } catch {
          // 保留控制句柄，调用方可再次检查和取消。
          return failure("CLEANUP_FAILED", "任务清理异常，未确认退出，请重试");
        }
        const finalTask = fetchTask(taskId);
        // 同时要求进程退出确认与持久化终态，避免重读刚写入的假成功状态。
        if (!result?.killed || finalTask?.status !== "cancelled") {
          return failure("CLEANUP_FAILED", "任务取消未确认，请检查最新状态后重试");
        }
        return replyJson({ok:true, id:taskId, pid:result.pid, status:finalTask.status, killed:true});
      }
  });


  // 桌面 GUI 控制桥接（10 个工具）
  // 适合桌面端快速 GUI 控制；复杂多步骤任务
  // 建议改用 Antigravity 派活。

  defineTool(server, {
    name: "wait_task",
    description: "等待一个或多个异步任务完成。",
    inputSchema:
      {
        taskId: z.string().optional().describe("任务标识"),
        taskIds: z.array(z.string()).min(1).max(10).optional().describe("任务标识列表"),
        waitMode: z.enum(["any", "all"]).optional().default("any").describe("等待模式"),
        summaryOnly,
        maxWaitSec: z.number().int().min(1).max(55).optional().default(45).describe("最长等待秒数"),
        pollMs: z.number().int().min(200).max(5000).optional().default(1000),
        raw: z.boolean().optional().default(false),
        stdoutOffset: z.number().int().min(0).optional().default(0),
        stderrOffset: z.number().int().min(0).optional().default(0),
        offsets: z.record(z.object({
          stdoutOffset: z.number().int().nonnegative().optional(),
          stderrOffset: z.number().int().nonnegative().optional()
        })).optional().describe("按任务 ID 保存的独立增量位置"),
        sendInput: z.string().optional().describe("发送输入")
      },
    run: async ({ taskId, taskIds, waitMode, maxWaitSec, pollMs, raw, summaryOnly, offsets, stdoutOffset, stderrOffset, sendInput }) => {
        const hasMulti = Array.isArray(taskIds) && taskIds.length > 0;
        if (!taskId && !hasMulti) {
          return replyError("wait_task", "Either taskId or taskIds[] is required.");
        }
  
        const started = Date.now();
        const deadline = started + maxWaitSec * 1000;
  
        // 多任务批量等待路径
        if (hasMulti) {
          const mergedIds = [...new Set([...(taskId ? [taskId] : []), ...taskIds])];
          recordAudit("wait_task", { taskIds: mergedIds, waitMode, maxWaitSec, summaryOnly });
  
          const readAll = () => mergedIds.map((id) => ({ id, task: fetchTask(id) }));
          let snapshots = readAll();
          const isDone = (list) => {
            const existing = list.filter((x) => x.task);
            if (existing.length === 0) return true;
            if (waitMode === "all") return existing.every((x) => x.task.status !== "running");
            return existing.some((x) => x.task.status !== "running");
          };
  
          while (!isDone(snapshots) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(50, deadline - Date.now()))));
            snapshots = readAll();
          }
  
          const perOutChars = Math.max(1200, Math.floor(8000 / mergedIds.length));
          const perErrChars = Math.max(600, Math.floor(3500 / mergedIds.length));
          const completedIds = [];
          const runningIds = [];
          const missingIds = [];
          const taskSummaries = [];
  
          for (const { id, task } of snapshots) {
            if (!task) {
              missingIds.push(id);
              taskSummaries.push({ id, found: false, status: "not_found" });
              continue;
            }
            if (task.status === "running") runningIds.push(id);
            else completedIds.push(id);
            // 保留分组结果和缺失编号，避免批量轮询重复传输全部任务日志。
            if (summaryOnly) {
              taskSummaries.push(taskSummary(task));
              continue;
            }
  
            // 批量等待优先采用每个任务自己的游标，兼容原有统一游标。
            const cursor = offsets?.[id];
            const out = sliceNewOutput(task.stdoutTail, task.stdoutTotalChars, cursor?.stdoutOffset ?? stdoutOffset);
            const err = sliceNewOutput(task.stderrTail, task.stderrTotalChars, cursor?.stderrOffset ?? stderrOffset);
            const outRaw = out.text;
            const errRaw = err.text;
            const outCompact = raw ? { compacted: false, text: outRaw } : condenseLogText(outRaw, { maxChars: perOutChars });
            const errCompact = raw ? { compacted: false, text: errRaw } : condenseLogText(errRaw, { maxChars: perErrChars });
            taskSummaries.push({
              id: task.id,
              status: task.status,
              exitCode: task.exitCode,
              cwd: task.cwd,
              startedAt: task.startedAt,
              finishedAt: task.finishedAt,
              nextStdoutOffset: out.nextOffset,
              nextStderrOffset: err.nextOffset,
              droppedBeforeTail: out.droppedBeforeTail || err.droppedBeforeTail,
              compacted: Boolean(outCompact.compacted || errCompact.compacted),
              output: outCompact.text,
              errors: errCompact.text
            });
          }
  
          return replyJson({
                waitMode,
                waitedSec: Math.round((Date.now() - started) / 1000),
                allFinished: runningIds.length === 0,
                completedIds,
                runningIds,
                ...(missingIds.length ? { missingIds } : {}),
                tasks: taskSummaries
              });
        }
  
        // 单任务兼容等待路径
        recordAudit("wait_task", { taskId, maxWaitSec, summaryOnly, hasInput: Boolean(sendInput) });
        let task = fetchTask(taskId);
        if (!task) {
          return replyError("wait_task", `Task 不存在: ${taskId}`);
        }
        let inputSent = false;
        if (typeof sendInput === "string" && sendInput.length > 0) {
          const child = taskProcesses.get(taskId);
          if (child && child.stdin && !child.stdin.destroyed && child.stdin.writable) {
            try {
              child.stdin.write(sendInput);
              inputSent = true;
            } catch {}
          }
        }
        while (task && task.status === "running" && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(50, deadline - Date.now()))));
          task = fetchTask(taskId);
        }
        // 等待期间任务记录可能已清理，沿用首次查询的缺失语义。
        if (!task) { return replyError("wait_task", `Task 不存在: ${taskId}`); }
        // 简报仍返回本次等待时长及交互输入受理结果。
        if (summaryOnly) {
          return replyJson({ ...taskSummary(task), waitedSec: Math.round((Date.now() - started) / 1000),
            ...(typeof sendInput === "string" ? { inputSent } : {}) });
        }
        const outSlice = sliceNewOutput(task.stdoutTail, task.stdoutTotalChars, stdoutOffset);
        const errSlice = sliceNewOutput(task.stderrTail, task.stderrTotalChars, stderrOffset);
        const outRaw = outSlice.text || (stdoutOffset > 0 ? "" : "(no stdout yet)");
        const errRaw = errSlice.text || "";
        const outCompact = raw || stdoutOffset > 0 ? { compacted: false, text: outRaw } : condenseLogText(outRaw, { maxChars: 6000 });
        const errCompact = raw || stderrOffset > 0 ? { compacted: false, text: errRaw } : condenseLogText(errRaw, { maxChars: 3000 });
  
        let gitChanges = null;
        if (task.status !== "running" && task.cwd && fs.existsSync(path.join(task.cwd, ".git"))) {
          try {
            const { stdout } = await runCapturedCommand("git", ["-C", task.cwd, "status", "--short"], { timeout: 5000 });
            const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
            gitChanges = lines.length ? lines.slice(0, 20) : [];
          } catch {}
        }
  
        return replyJson({
              id: task.id,
              status: task.status,
              waitedSec: Math.round((Date.now() - started) / 1000),
              ...(typeof sendInput === "string" ? { inputSent } : {}),
              cwd: task.cwd,
              startedAt: task.startedAt,
              finishedAt: task.finishedAt,
              exitCode: task.exitCode,
              nextStdoutOffset: outSlice.nextOffset,
              nextStderrOffset: errSlice.nextOffset,
              compacted: Boolean(outCompact.compacted || errCompact.compacted),
              output: outCompact.text,
              errors: errCompact.text,
              ...(gitChanges !== null ? { gitChanges } : {})
            });
      }
  });

  defineTool(server, {
    name: "local_memory",
    description: "读写共享记忆，支持检索与安全追加。",
    inputSchema:
      {
        action: z.enum(["read", "search", "append"]).default("read"),
        scope: z.enum(["private", "handoff"]).default("private").describe("仅 handoff 提供跨客户端交接"),
        query: z.string().optional().describe("查询内容"),
        entry: z.string().optional().describe("记忆条目"),
        maxChars: z.number().int().min(1000).max(48000).optional().default(12000).describe("最大字符数"),
        tailLines: z.number().int().min(0).max(500).optional().default(0).describe("尾部行数")
      },
    run: async ({ action, query, entry, maxChars, tailLines, scope }) => {
        recordAudit("local_memory", { action, query: query?.slice(0, 80), entryLen: entry?.length || 0, maxChars, tailLines });
        const { memoryPath, sidecarPath } = ctx.memoryPaths(scope);
        const res = accessSharedMemory({ action, query, entry, memoryPath, sidecarPath, maxMainLines: 100, maxChars, tailLines });
        return replyJson(res);
      }
  });


  // 浏览器双栈、任务等待与文件 Git 管理工具：
  // 项目诊断、窗口控制与批量大纲（8 个工具）

}
