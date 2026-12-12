// SPDX-License-Identifier: AGPL-3.0-only
import { getAppContext } from "../server/app-context.mjs";
import { createTerminalSessionManager } from "../runtime/terminal-sessions.mjs";
import { defineTool, replyJson } from "./toolkit.mjs";

// HTTP 每次请求新建 MCP Server，进程级管理器保留已授权会话。
export const terminals = createTerminalSessionManager();

/** 注册持久终端，启动时检查工作目录，日志不保存输入正文。 */
export function registerTerminalTools(server) {
    const { z, resolveAllowedPath, DEFAULT_CWD, mcpCallContext, recordAudit } = getAppContext();
    defineTool(server, {
        name: "terminal_session",
        description: "持续使用同一个交互进程。支持启动、输入、增量读取与关闭，超时清理进程树。",
        inputSchema: {
            action: z.enum(["start", "send", "read", "close"]),
            runtime: z.enum(["powershell", "bash", "python", "node"]).optional(),
            cwd: z.string().optional(), sessionId: z.string().uuid().optional(),
            input: z.string().max(65536).optional(), newline: z.boolean().optional(),
            expectRegex: z.string().min(1).max(256).optional(),
            idleReadyMs: z.number().int().min(50).max(10000).optional(),
            timeoutMs: z.number().int().min(100).max(55000).optional(),
            offset: z.number().int().nonnegative().optional(),
            maxChars: z.number().int().min(100).max(24000).optional()
        },
        run: async (args, extra) => {
            if (args.action === "start") { args.cwd = resolveAllowedPath(args.cwd || DEFAULT_CWD); }
            recordAudit("terminal_session", { action: args.action, runtime: args.runtime });
            const res = await terminals.run(mcpCallContext.getStore().principal, args, extra?.signal);
            return { ...replyJson(res), isError: !res.ok };
        }
    });
}
