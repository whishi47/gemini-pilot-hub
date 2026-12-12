// SPDX-License-Identifier: AGPL-3.0-only
import { getAppContext } from "../server/app-context.mjs";
import { systemInspect } from "../runtime/system-inspect.mjs";
import { defineTool, replyJson } from "./toolkit.mjs";

/** 注册固定查询类型，按当前路径策略返回系统信息。 */
export function registerSystemTools(server) {
    const { z, resolveAllowedPath, recordAudit } = getAppContext();
    defineTool(server, {
        name: "system_inspect",
        description: "无 Shell 查询机器概览、磁盘、目录、文件属性、工具链、进程、端口或计划任务。",
        inputSchema: {
            action: z.enum(["overview", "disk", "directory", "file_stat", "toolchain", "processes", "ports", "scheduled_tasks"]),
            paths: z.array(z.string().min(1)).max(32).optional(),
            limit: z.number().int().min(1).max(200).optional()
        },
        run: async args => {
            recordAudit("system_inspect", {action: args.action, count: args.paths?.length});
            const info = await systemInspect(args, resolveAllowedPath);
            return { ...replyJson(info), isError: !info.ok };
        }
    });
}
