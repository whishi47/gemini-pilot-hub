// Gemini Pilot Hub - 模块化 MCP 运行时。
// SPDX-License-Identifier: AGPL-3.0-only
import { getAppContext } from "../server/app-context.mjs";
import { defineTool, replyError, replyJson, replyText } from "./toolkit.mjs";

/** 注册命令、进程与项目检查工具，工作目录按当前请求主体授权。 */
export function registerExecTools(server) {
  const ctx = getAppContext();
  const {
    fs, path, spawn, z, diagnoseProject, executeChecks, composePowerShellCommand, composeShellCommand, stageTempScript, IS_WIN, TMP_CAPTURES_DIR, runCapturedCommand, DEFAULT_CWD, recordAudit, resolveAllowedPath, terminateProcessTree, startAsyncJob, runSupervisedCommand
  } = ctx;
  const config = ctx.configProxy;
  const updateState = ctx.updateStateProxy;
  defineTool(server, {
    name: "run_shell",
    description: "在本地 Shell 中执行命令，支持异步与超时控制。",
    inputSchema:
      {
        command: z.string().describe("命令内容"),
        cwd: z.string().optional().default(DEFAULT_CWD).describe("工作目录"),
        asyncMode: z.boolean().optional().default(false),
        timeoutSec: z.number().int().min(5).max(120).optional().default(45).describe("超时秒数"),
        asyncTimeoutSec: z.number().int().min(0).max(3600).optional().default(0).describe("异步超时秒数")
      },
    run: async ({ command, cwd, asyncMode, timeoutSec, asyncTimeoutSec }) => {
        const resolvedCwd = resolveAllowedPath(cwd);
        recordAudit("run_shell", { cwd: resolvedCwd, asyncMode, command: command.slice(0, 300) });
        const inv = composeShellCommand(command, { tmpDir: TMP_CAPTURES_DIR, prefix: "hub_sh" });
  
        if (asyncMode) {
          const task = startAsyncJob({
            prefix: "sh",
            exe: inv.exe,
            args: inv.args,
            cwd: resolvedCwd,
            label: command.slice(0, 100),
            timeoutMs: asyncTimeoutSec > 0 ? asyncTimeoutSec * 1000 : 0,
            onFinish: () => inv.cleanup()
          });
          return replyJson({ taskId: task.id, status: "running", shellMode: inv.mode });
        }
  
        try {
          const res = await runSupervisedCommand({
            exe: inv.exe,
            args: inv.args,
            cwd: resolvedCwd,
            timeoutMs: timeoutSec * 1000,
            maxOutputChars: config.maxOutputChars || 32000
          });
          return {
            content: [{
              type: "text",
              text: `ExitCode: ${res.exitCode}\n--- STDOUT ---\n${res.stdout}\n--- STDERR ---\n${res.stderr}`
            }],
            isError: res.isError
          };
        } finally {
          inv.cleanup();
        }
      }
  });

  defineTool(server, {
    name: "run_script",
    description: "直接执行 Node.js 或 Python 脚本源码。",
    inputSchema:
      {
        runtime: z.enum(["node", "python"]).describe("运行时"),
        code: z.string().min(1).describe("脚本代码"),
        args: z.array(z.string()).optional().default([]).describe("附加参数"),
        cwd: z.string().optional().default(DEFAULT_CWD).describe("工作目录"),
        esm: z.boolean().optional().default(false).describe("是否按 ESM 执行"),
        asyncMode: z.boolean().optional().default(false).describe("是否异步执行"),
        timeoutSec: z.number().int().min(5).max(600).optional().default(60).describe("超时秒数")
      },
    run: async ({ runtime, code, args, cwd, esm, asyncMode, timeoutSec }) => {
        const resolvedCwd = resolveAllowedPath(cwd);
        recordAudit("run_script", { runtime, cwd: resolvedCwd, esm, asyncMode, argCount: args.length, codeLen: code.length });
        const tmp = stageTempScript({ runtime, code, esm, tmpDir: TMP_CAPTURES_DIR });
  
        const rawExe = runtime === "node" ? process.execPath : (config.pythonPath || (IS_WIN ? "python" : "python3"));
        const rawArgs = [tmp.filePath, ...args];
        const extraEnv = runtime === "node"
          ? {
              NODE_PATH: [
                path.join(resolvedCwd, "node_modules"),
                process.env.NODE_PATH || ""
              ].filter(Boolean).join(path.delimiter)
            }
          : {
              PYTHONIOENCODING: "utf-8",
              PYTHONUTF8: "1",
              PYTHONPATH: [
                resolvedCwd,
                process.env.PYTHONPATH || ""
              ].filter(Boolean).join(path.delimiter)
            };
  
        if (asyncMode) {
          const firstLine = code.trim().split(/\r?\n/)[0]?.slice(0, 80) || "";
          const task = startAsyncJob({
            prefix: "script",
            exe: rawExe,
            args: rawArgs,
            cwd: resolvedCwd,
            label: `[${runtime}${runtime === "node" && esm ? ":esm" : ""}] ${firstLine}`,
            env: extraEnv,
            timeoutMs: timeoutSec * 1000,
            onFinish: () => tmp.cleanup()
          });
          return replyJson({ taskId: task.id, status: "running", runtime, cwd: resolvedCwd, timeoutSec });
        }
  
        try {
          const res = await runSupervisedCommand({
            exe: rawExe,
            args: rawArgs,
            cwd: resolvedCwd,
            env: { ...process.env, ...extraEnv },
            timeoutMs: timeoutSec * 1000,
            maxOutputChars: config.maxOutputChars || 32000
          });
          return {
            content: [{
              type: "text",
              text: `Runtime: ${runtime}\nExitCode: ${res.exitCode}\n--- STDOUT ---\n${res.stdout}\n--- STDERR ---\n${res.stderr}`
            }],
            isError: res.isError
          };
        } finally {
          tmp.cleanup();
        }
      }
  });

  defineTool(server, {
    name: "manage_process",
    description: "查询端口与进程，并支持启动、停止与安全清理。",
    inputSchema:
      {
        action: z.enum(["list_ports", "start_detached", "stop_pid", "safe_cleanup"]),
        ports: z.array(z.number().int()).optional().describe("端口列表"),
        commandLine: z.string().optional().describe("命令行"),
        cwd: z.string().optional().describe("工作目录"),
        pid: z.number().int().optional().describe("进程标识")
      },
    run: async ({ action, ports, commandLine, cwd, pid }) => {
        recordAudit("manage_process", { action, ports, pid, commandLine: commandLine?.slice(0, 150) });
        if (action === "list_ports") {
          if (!IS_WIN) {
            const cmd = process.platform === "darwin"
              ? "lsof -nP -iTCP -sTCP:LISTEN | head -n 45"
              : "(ss -tulpn 2>/dev/null || lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null) | head -n 45";
            const inv = composeShellCommand(cmd, { tmpDir: TMP_CAPTURES_DIR, prefix: "mp_ports" });
            try {
              const { stdout } = await runCapturedCommand(inv.exe, inv.args, { timeout: 15000 });
              return replyText(stdout.trim() || "[]");
            } finally {
              inv.cleanup();
            }
          }
          const filter = Array.isArray(ports) && ports.length > 0
            ? `Where-Object { $_.LocalPort -in @(${ports.join(",")}) }`
            : "Select-Object -First 40";
          const ps = `$arr = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | ${filter} | Sort-Object LocalPort | ForEach-Object { $p = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue; [ordered]@{ port=$_.LocalPort; pid=$_.OwningProcess; name=$p.ProcessName } }); ConvertTo-Json -InputObject $arr -Compress`;
          const inv = composePowerShellCommand(ps, { tmpDir: TMP_CAPTURES_DIR, prefix: "mp_ports" });
          try {
            const { stdout } = await runCapturedCommand("powershell.exe", inv.args, { timeout: 15000 });
            return replyText(stdout.trim() || "[]");
          } finally {
            inv.cleanup();
          }
        }
        if (action === "start_detached") {
          if (!commandLine) return replyError("manage_process", "commandLine is required for start_detached");
          // 全局默认工作目录可能在当前客户端的项目范围之外。
          const workDir = resolveAllowedPath(cwd || DEFAULT_CWD);
          if (!IS_WIN) {
            const shellExe = fs.existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
            const child = spawn(shellExe, ["-c", commandLine], { cwd: workDir, detached: true, stdio: "ignore" });
            child.unref();
            return replyText(JSON.stringify({ returnValue: 0, processId: child.pid, cwd: workDir }));
          }
          const ps = `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${commandLine.replace(/'/g, "''")}'; CurrentDirectory = '${workDir.replace(/'/g, "''")}' }; [ordered]@{ returnValue=$r.ReturnValue; processId=$r.ProcessId; cwd='${workDir.replace(/'/g, "''")}' } | ConvertTo-Json -Compress`;
          const inv = composePowerShellCommand(ps, { tmpDir: TMP_CAPTURES_DIR, prefix: "mp_start" });
          try {
            const { stdout } = await runCapturedCommand("powershell.exe", inv.args, { timeout: 15000 });
            const rawText = stdout.trim();
            let parsed = null;
            try { parsed = JSON.parse(rawText); } catch {}
            if (parsed && parsed.returnValue !== 0) {
              const codeHints = { 2: "Access Denied", 3: "Insufficient Privilege", 8: "Unknown Failure", 9: "Path Not Found", 21: "无效的Parameter" };
              return {
                content: [{ type: "text", text: JSON.stringify({ ...parsed, ok: false, error: codeHints[parsed.returnValue] || `Win32_Process.Create failed (returnValue=${parsed.returnValue})` }) }],
                isError: true
              };
            }
            return replyText(rawText);
          } finally {
            inv.cleanup();
          }
        }
        if (action === "stop_pid") {
          if (!pid || pid <= 0) return replyError("manage_process", "Valid positive pid is required for stop_pid");
          if (pid === process.pid || pid === process.ppid) {
            return replyError("manage_process", `Refusing to terminate hub server/daemon PID (${pid}).`);
          }
          const killed = await terminateProcessTree(pid);
          if (!killed) {
            return replyError("manage_process", JSON.stringify({ stoppedPid: pid, ok: false, error: `无法terminate process tree for PID ${pid} (not found or access denied).` }));
          }
          return replyText(JSON.stringify({ stoppedPid: pid, ok: true, treeKilled: true }));
        }
        if (action === "safe_cleanup") {
          const cleanupScript = config.safeCleanupScript;
          if (!cleanupScript) {
            return replyError("manage_process", "safeCleanupScript is not configured in config.json.");
          }
          if (!fs.existsSync(cleanupScript)) {
            return replyError("manage_process", `Safe cleanup script 不存在: ${cleanupScript}`);
          }
          const runnerExe = IS_WIN ? "powershell.exe" : (fs.existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh");
          const runnerArgs = IS_WIN ? ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", cleanupScript] : [cleanupScript];
          const { stdout, stderr } = await runCapturedCommand(runnerExe, runnerArgs, { timeout: 20000 });
          return replyText((stdout || stderr || "safe_cleanup completed").trim());
        }
        return replyError("manage_process", `Unsupported action: ${action}`);
      }
  });

  defineTool(server, {
    name: "run_checks",
    description: "并行执行多条校验命令并返回精简摘要。",
    inputSchema:
      {
        checks: z.array(z.object({
          name: z.string().optional(),
          command: z.string().describe("命令内容"),
          cwd: z.string().optional().default(DEFAULT_CWD),
          timeoutSec: z.number().int().min(5).max(55).optional()
        })).min(1).max(6),
        timeoutSec: z.number().int().min(5).max(55).optional().default(45)
      },
    run: async ({ checks, timeoutSec }) => {
        recordAudit("run_checks", { count: checks.length });
        const res = await executeChecks(checks, resolveAllowedPath, { timeoutSec, defaultCwd: DEFAULT_CWD });
        return replyJson(res);
      }
  });

  defineTool(server, {
    name: "project_diagnostics",
    description: "运行项目静态诊断命令并汇总结果。",
    inputSchema:
      {
        projectDir: z.string().describe("项目目录"),
        kind: z.enum(["auto", "tsc", "eslint", "node_syntax"]).optional().default("auto"),
        timeoutSec: z.number().int().min(5).max(55).optional().default(45)
      },
    run: async ({ projectDir, kind, timeoutSec }) => {
        const resolved = resolveAllowedPath(projectDir);
        recordAudit("project_diagnostics", { resolved, kind });
        const res = await diagnoseProject({ projectDir: resolved, kind, timeoutMs: timeoutSec * 1000 });
        return replyJson(res);
      }
  });

}
