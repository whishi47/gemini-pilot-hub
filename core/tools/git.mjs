// Gemini Pilot Hub - 模块化 MCP 运行时。
// SPDX-License-Identifier: AGPL-3.0-only
import { getAppContext } from "../server/app-context.mjs";
import { defineTool, replyError, replyJson, replyText } from "./toolkit.mjs";

export function registerGitTools(server) {
  const ctx = getAppContext();
  const {
    path, execFile, z, runCapturedCommand, recordAudit, resolveAllowedPath
  } = ctx;
  const config = ctx.configProxy;
  const updateState = ctx.updateStateProxy;
  defineTool(server, {
    name: "git_inspect",
    description: "只读检查 Git 仓库状态、差异与提交历史。",
    inputSchema:
      {
        repoDir: z.string().describe("仓库路径"),
        mode: z.enum(["status", "diff_stat", "diff", "log"]).optional().default("status"),
        filePath: z.string().optional().describe("文件路径"),
        limit: z.number().int().min(1).max(50).optional().default(10).describe("数量上限")
      },
    run: async ({ repoDir, mode, filePath, limit }) => {
        const resolved = resolveAllowedPath(repoDir);
        recordAudit("git_inspect", { resolved, mode, filePath, limit });
        let args;
        if (mode === "status") args = ["-C", resolved, "status", "--short", "-b"];
        else if (mode === "diff_stat") args = ["-C", resolved, "diff", "--stat"];
        else if (mode === "diff") args = filePath ? ["-C", resolved, "diff", "--", filePath] : ["-C", resolved, "diff"];
        else args = ["-C", resolved, "log", `--oneline`, `-n`, String(limit)];
  
        const { stdout, stderr } = await runCapturedCommand("git", args, { timeout: 15000 });
        const cap = config.maxOutputChars || 32000;
        const text = (stdout || stderr || "(clean / empty)").slice(0, cap);
        return { content: [{ type: "text", text }] };
      }
  });

  defineTool(server, {
    name: "git_action",
    description: "执行 Git 写操作，如添加、提交、推送与切换分支。",
    inputSchema:
      {
        repoDir: z.string().describe("仓库路径"),
        action: z.enum(["add", "commit", "push", "pull", "stash", "checkout", "branch"]),
        paths: z.array(z.string()).optional().describe("路径列表"),
        message: z.string().optional().describe("提交信息"),
        remote: z.string().optional().default("origin"),
        branchName: z.string().optional().describe("分支名称"),
        extraArgs: z.array(z.string()).optional().default([])
      },
    run: async ({ repoDir, action, paths, message, remote, branchName, extraArgs }) => {
        const resolved = resolveAllowedPath(repoDir);
        recordAudit("git_action", { resolved, action, branchName });
        const ACTION_SAFE_FLAGS = {
          add: new Set(["-u", "-A"]),
          commit: new Set(["--no-verify", "--amend", "--allow-empty", "-a"]),
          push: new Set(["-u", "--set-upstream", "--force-with-lease", "--tags", "--no-verify"]),
          pull: new Set(["--rebase", "--autostash", "--tags"]),
          stash: new Set(["-u", "pop", "list", "apply", "drop"]),
          checkout: new Set(["-b"]),
          branch: new Set(["-a", "-d", "-D"])
        };
        const allowedForAction = ACTION_SAFE_FLAGS[action] || new Set();
        for (const flag of extraArgs || []) {
          if (!allowedForAction.has(flag)) {
            return replyError("git_action", `Disallowed git extraArg for action='${action}': ${flag}`);
          }
        }
        if (remote && remote.startsWith("-")) {
          return replyError("git_action", `无效的remote name: ${remote}`);
        }
        if (branchName && branchName.startsWith("-")) {
          return replyError("git_action", `无效的branchName: ${branchName}`);
        }
        const validateRepoPaths = (list) => {
          const normRepo = resolved.toLowerCase();
          const normRepoPrefix = normRepo.endsWith(path.sep) ? normRepo : normRepo + path.sep;
          for (const p of list) {
            if (p.startsWith("-")) return `无效的path: ${p}`;
            const absP = path.resolve(resolved, p).toLowerCase();
            if (absP !== normRepo && !absP.startsWith(normRepoPrefix)) return `Path escapes repoDir: ${p}`;
          }
          return null;
        };
        const gitArgs = ["-C", resolved];
        if (action === "add") {
          if (paths && paths.length) {
            const pathErr = validateRepoPaths(paths);
            if (pathErr) return replyError("git_action", `git add error: ${pathErr}`);
            gitArgs.push("add", "--", ...paths);
          } else {
            gitArgs.push("add", "-A");
          }
        } else if (action === "commit") {
          if (!message) return replyError("git_action", "message is required for git_action commit");
          gitArgs.push("commit", "-m", message, ...extraArgs);
        } else if (action === "push") {
          gitArgs.push("push", ...extraArgs, "--", remote, ...(branchName ? [branchName] : []));
        } else if (action === "pull") {
          gitArgs.push("pull", ...extraArgs, "--", remote, ...(branchName ? [branchName] : []));
        } else if (action === "stash") {
          const subCmds = (extraArgs || []).filter((f) => ["pop", "list", "apply", "drop"].includes(f));
          if (subCmds.length > 1) {
            return replyError("git_action", `Conflicting stash subcommands: ${subCmds.join(", ")}`);
          }
          if (subCmds.length === 1) {
            if (message) {
              return replyError("git_action", `Cannot combine message with git stash '${subCmds[0]}'. Omit message or use stash push.`);
            }
            gitArgs.push("stash", subCmds[0]);
          } else {
            gitArgs.push("stash", "push", ...(extraArgs || []), ...(message ? ["-m", message] : []));
            if (paths && paths.length) {
              const pathErr = validateRepoPaths(paths);
              if (pathErr) return replyError("git_action", `git stash error: ${pathErr}`);
              gitArgs.push("--", ...paths);
            }
          }
        } else if (action === "checkout") {
          if (!branchName) return replyError("git_action", "branchName is required for git_action checkout");
          gitArgs.push("checkout", ...extraArgs, branchName);
        } else if (action === "branch") {
          gitArgs.push("branch", ...extraArgs, ...(branchName ? [branchName] : []));
        }
        try {
          const { stdout, stderr } = await runCapturedCommand("git", gitArgs, {
            cwd: resolved,
            timeout: 45000,
            env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }
          });
          return replyJson({ ok: true, action, stdout: (stdout || "").trim(), stderr: (stderr || "").trim() });
        } catch (err) {
          return {
            content: [{
              type: "text",
              text: JSON.stringify({ ok: false, action, error: err?.message, stdout: (err.stdout || "").trim(), stderr: (err.stderr || "").trim() }, null, 2)
            }],
            isError: true
          };
        }
      }
  });

}
