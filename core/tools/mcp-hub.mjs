// SPDX-License-Identifier: AGPL-3.0-only
import { getAppContext } from "../server/app-context.mjs";
import { createMcpHubManager } from "../runtime/mcp-hub.mjs";
import { defineTool, replyJson } from "./toolkit.mjs";

// 共享连接池按请求主体隔离，关闭服务时统一清理。
export const mcpHub = createMcpHubManager();

/** 注册可选外部服务目录，调用参数只用于目标工具，不参与进程启动。 */
export function registerMcpHubTools(server) {
    const { z, mcpCallContext, recordAudit, configProxy, resolveAllowedPath } = getAppContext();
    defineTool(server, {
        name: "mcp_hub",
        description: "查看或调用外部 stdio MCP 工具。reconnect 指定 server 时立即重连，省略时回收当前客户端的连接并重置熔断，下次调用时按需连接。",
        inputSchema: {
            action:z.enum(["catalog","tools","call","reconnect"]).default("catalog"),
            server:z.string().max(80).optional(), tool:z.string().max(200).optional(),
            cursor:z.string().max(2000).optional(), arguments:z.record(z.unknown()).optional()
        },
        run: async (args, extra) => {
            recordAudit("mcp_hub", {action:args.action, server:args.server, tool:args.tool});
            const result = await mcpHub.run(configProxy.mcpHub, mcpCallContext.getStore().principal, args,
                resolveAllowedPath, extra?.signal);
            return args.action === "call" ? result : replyJson(result);
        }
    });
}
