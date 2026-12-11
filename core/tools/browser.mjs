// Gemini Pilot Hub - 模块化 MCP 运行时。
// SPDX-License-Identifier: AGPL-3.0-only
import { getAppContext } from "../server/app-context.mjs";
import { defineTool, replyError, replyJson, replyText } from "./toolkit.mjs";

export function registerBrowserTools(server) {
  const ctx = getAppContext();
  const {
    http, path, z, invokeDesktopBridge, invokeBrowserBridge, reattachBrowserBridge, recordAudit, resolveAllowedPath, tasks
  } = ctx;
  const config = ctx.configProxy;
  const updateState = ctx.updateStateProxy;
  defineTool(server, {
    name: "browser_cua",
    description: "通过桌面桥接控制浏览器，模拟真人操作。",
    inputSchema:
      {
        action: z.enum([
          "prepare",
          "get_state",
          "navigate",
          "click",
          "type",
          "select",
          "dialog",
          "download",
          "set_input_files",
          "pointer",
          "motion_policy"
        ]).describe("桌面桥接的浏览器动作"),
        args: z.record(z.any()).optional().default({}).describe("附加参数")
      },
    run: async ({ action, args }) => {
        const toolMap = {
          prepare: "browser_prepare",
          get_state: "get_browser_state",
          navigate: "browser_navigate",
          click: "browser_click",
          type: "browser_type",
          select: "browser_select",
          dialog: "browser_dialog",
          download: "browser_download",
          set_input_files: "browser_set_input_files",
          pointer: "browser_pointer",
          motion_policy: "browser_motion_policy"
        };
        const cuaTool = toolMap[action];
        recordAudit("browser_cua", { action, cuaTool });
        if (action === "set_input_files") {
          const uploadPaths = [
            ...(Array.isArray(args?.files) ? args.files : []),
            ...(Array.isArray(args?.paths) ? args.paths : []),
            ...(typeof args?.file === "string" ? [args.file] : []),
            ...(typeof args?.filePath === "string" ? [args.filePath] : [])
          ];
          for (const p of uploadPaths) resolveAllowedPath(String(p));
        }
        return await invokeDesktopBridge(cuaTool, args || {}, 60000);
      }
  });

  defineTool(server, {
    name: "browser_devtools",
    description: "通过 Chrome DevTools 协议控制浏览器。",
    inputSchema:
      {
        action: z.enum([
          "list_pages",
          "new_page",
          "select_page",
          "close_page",
          "navigate_page",
          "take_snapshot",
          "take_screenshot",
          "click",
          "hover",
          "drag",
          "fill",
          "fill_form",
          "type_text",
          "press_key",
          "upload_file",
          "evaluate_script",
          "list_console_messages",
          "get_console_message",
          "list_network_requests",
          "get_network_request",
          "wait_for",
          "handle_dialog",
          "emulate",
          "resize_page",
          "get_css_styles",
          "lighthouse_audit",
          "performance_start_trace",
          "performance_stop_trace",
          "performance_analyze_insight",
          "take_heapsnapshot",
          "set_logpoints",
          "screencast_start",
          "screencast_stop"
        ]).describe("DevTools 工具名称"),
        args: z.record(z.any()).optional().default({}).describe("附加参数"),
        reconnect: z.boolean().optional().default(false).describe("是否重连"),
        browserUrl: z.string().optional().describe("浏览器调试地址")
      },
    run: async ({ action, args, reconnect, browserUrl }) => {
        recordAudit("browser_devtools", { action, reconnect, ...(browserUrl ? { browserUrl } : {}) });
        if (action === "upload_file") {
          const uploadPaths = [
            ...(typeof args?.filePath === "string" ? [args.filePath] : []),
            ...(typeof args?.path === "string" ? [args.path] : []),
            ...(Array.isArray(args?.files) ? args.files : [])
          ];
          for (const p of uploadPaths) resolveAllowedPath(String(p));
        }
        if (reconnect || browserUrl) {
          try {
            await reattachBrowserBridge(browserUrl ? { browserUrl } : {});
          } catch (err) {
            return {
              content: [{ type: "text", text: `[browser_devtools reconnect error] ${err?.message || err}` }],
              isError: true
            };
          }
        }
        return await invokeBrowserBridge(action, args || {}, 60000);
      }
  });

}
