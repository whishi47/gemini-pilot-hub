// Gemini Pilot Hub - 模块化 MCP 运行时。
// SPDX-License-Identifier: AGPL-3.0-only
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { acquireResourceLock } from "../server/openapi-entry.mjs";
import { measureWriteBytes } from "../rate-guard.mjs";
import { registerMcpHubTools } from "./mcp-hub.mjs";
import { registerSystemTools } from "./system.mjs";
import { registerTerminalTools } from "./terminal.mjs";
import { registerPipelineTools } from "./pipeline.mjs";
import { isToolEnabledForGroups, suggestToolName } from "./tool-groups.mjs";
import { registerDesktopTools } from "./desktop.mjs";
import { registerGuardTools } from "./guard.mjs";
import { registerBatchTools } from "./batch.mjs";
import { registerGitTools } from "./git.mjs";
import { registerFsTools } from "./fs.mjs";
import { registerBrowserTools } from "./browser.mjs";
import { registerAgentTools } from "./agent.mjs";
import { registerExecTools } from "./exec.mjs";

/** 组装 MCP 服务。各入口共用动态策略、调用审计和负载计量。 */
export function buildToolServer(ctx, requestContext = {}) {
  const { fs, recordAudit, renderGateNotice, attachGateNotice, loadGuard, pilotLogger, IS_STDIO_MODE, APP_VERSION, auditLogger, checkToolPolicy, sanitizeToolResponse, mcpCallContext, IS_WIN } = ctx;
  const config = ctx.configProxy;
  const requestPrincipal = requestContext.principal || (IS_STDIO_MODE ? "stdio" : "http");
  const requestId = requestContext.requestId || "";
  const server = new McpServer({
    name: "gemini-pilot-hub",
    version: APP_VERSION
  });

  const registered = new Set();
  const policy = () => ctx.mergeMonotonicPolicy(config, requestContext.policy);
  const available = (name) => {
    // 可选聚合器未开启时同时隐藏列表项和调用入口。
    if (name === "mcp_hub" && config.mcpHub?.enabled !== true) { return false; }
    const {enabledToolGroups, enabledTools} = policy();
    // 列表、拼写建议、直调和每个流水线步骤共用同一可见范围。
    if (enabledTools !== undefined && !enabledTools.includes(name)) { return false; }
    return registered.has(name) && isToolEnabledForGroups(name, enabledToolGroups);
  };
  const rawTool = server.tool.bind(server);
  server.tool = (...args) => {
    const toolName = args[0];
    registered.add(toolName);
    // MCP SDK 在带 annotations 的工具注册中会把选项对象放在处理函数之后，
    // 不能固定取最后一个参数，否则该工具会绕过统一的负载门阀与日志包装。
    const handlerIdx = args.findLastIndex((item) => typeof item === "function");
    const origHandler = args[handlerIdx];
    if (typeof origHandler === "function") {
      args[handlerIdx] = async (...hArgs) => {
        const t0 = Date.now();
        ctx.sync();
        const active = mcpCallContext.getStore();
        // 内部步骤仍由 SDK 校验参数，共享外层调用窗口，仅追加写入字节。
        if (active?.parentEvent) {
          active.parentEvent.writeBytes += measureWriteBytes(toolName, hArgs[0]);
          return origHandler(...hArgs);
        }
        const guardToken = loadGuard.begin(toolName, hArgs[0] || {});
        if (active) { active.event = guardToken.event; }
        if (guardToken.blocked) {
          const snapshot = guardToken.snapshot;
          recordAudit("load_guard_block", { tool: toolName, calls: snapshot.calls, inputChars: snapshot.inputChars, responseChars: snapshot.responseChars, writeBytes: snapshot.writeBytes, durationMs: snapshot.durationMs, reasons: snapshot.hardReasons });
          return { isError: true, structuredContent: {status:429, code:"COMPACT_REQUIRED"}, content: [{ type: "text", text: renderGateNotice(snapshot, "hard", { blocked: true, toolName }) }] };
        }
        try {
          const result = await origHandler(...hArgs);
          const ms = Date.now() - t0;
          const snapshot = loadGuard.finish(guardToken, result);
          // 禁用明细遥测时仍保留门阀与业务审计。
          if (config.metricsEnabled !== false) { recordAudit("load_guard_metric", { tool: toolName, inputChars: guardToken.event?.inputChars || 0, outputChars: guardToken.event?.outputChars || 0, writeBytes: guardToken.event?.writeBytes || 0, latencyMs: guardToken.event?.latencyMs || ms, level: snapshot.level, calls: snapshot.calls, inputTotalChars: snapshot.inputChars, responseChars: snapshot.responseChars, durationMs: snapshot.durationMs }); }
          if (result?.isError) {
            // 原始错误消息可能包含凭据，运行日志只记录工具名和耗时。
            pilotLogger.logEvent("ERROR", "tool", `${toolName} failed (${ms}ms)`);
          } else if (ms >= 5000) {
            pilotLogger.logEvent("WARN", "tool", `${toolName} slow (${ms}ms)`);
          }
          const warnTransition = config.loadGuard?.enabled !== false ? loadGuard.shouldWarn(snapshot) : false;
          if (config.loadGuard?.enabled !== false && snapshot.level !== "normal" && warnTransition) {
            recordAudit("load_guard", { tool: toolName, level: snapshot.level, calls: snapshot.calls, inputChars: snapshot.inputChars, responseChars: snapshot.responseChars, writeBytes: snapshot.writeBytes, durationMs: snapshot.durationMs, reasons: snapshot.level === "hard" ? snapshot.hardReasons : snapshot.softReasons });
            return attachGateNotice(result, snapshot, snapshot.level, { toolName });
          }
          return result;
        } catch (err) {
          const ms = Date.now() - t0;
          const snapshot = loadGuard.finish(guardToken, { content: [{ type: "text", text: String(err?.message || err) }] });
          // 禁用明细遥测时仍保留门阀与业务审计。
          if (config.metricsEnabled !== false) { recordAudit("load_guard_metric", { tool: toolName, inputChars: guardToken.event?.inputChars || 0, outputChars: guardToken.event?.outputChars || 0, writeBytes: guardToken.event?.writeBytes || 0, latencyMs: guardToken.event?.latencyMs || ms, level: snapshot.level, calls: snapshot.calls, inputTotalChars: snapshot.inputChars, responseChars: snapshot.responseChars, durationMs: snapshot.durationMs, error: true }); }
          pilotLogger.logEvent("ERROR", "tool", `${toolName} threw (${ms}ms)`);
          throw err;
        }
      };
    }
    return rawTool(...args);
  };
  registerDesktopTools(server);
  registerGuardTools(server);
  registerBatchTools(server, () => available("local_memory"));
  registerGitTools(server);
  registerFsTools(server);
  registerBrowserTools(server);
  registerAgentTools(server);
  registerExecTools(server);
  registerTerminalTools(server);
  registerSystemTools(server);
  registerMcpHubTools(server);
  registerPipelineTools(server, {
    isToolAvailable: (name) => available(name) && !["run_pipeline", "load_guard_recover", "mcp_hub"].includes(name),
    invokeInternalTool: (name, args, extra) => server.server._requestHandlers.get("tools/call")(
      { method: "tools/call", params: { name, arguments: args } }, extra
    )
  });
  const WINDOWS_ONLY_OCR_TOOLS = new Set(["desktop_ocr_find", "desktop_find_image"]);
  const CUA_TOOLS = new Set([
    "desktop_list_windows", "desktop_get_window_state", "desktop_get_desktop_state",
    "desktop_bring_to_front", "desktop_click", "desktop_drag", "desktop_type_text",
    "desktop_hotkey", "desktop_scroll", "desktop_clipboard", "desktop_run_steps",
    "desktop_window_control", "browser_cua"
  ]);
  const READ_ONLY_ANNOTATION_TOOLS = new Set([
    "system_inspect", "list_dir", "read_file", "find_files", "grep_search", "code_outline",
    "batch_read", "batch_outline", "batch_search", "project_bootstrap", "git_inspect",
    "list_antigravity_conversations", "read_conversation_transcript",
    "get_task_status", "list_tasks","load_guard_status",
    "desktop_list_windows", "desktop_get_window_state", "desktop_get_desktop_state"
  ]);
  const NON_DESTRUCTIVE_MIXED_TOOLS = new Set([
    "run_checks", "project_diagnostics", "local_memory", "wait_task",
    "desktop_bring_to_front", "desktop_clipboard",
    "desktop_ocr_find", "desktop_find_image", "vision_inspect", "load_guard_recover"
  ]);
  try {
    const handlers = server.server?._requestHandlers;
    const origList = handlers?.get("tools/list");
    if (typeof origList === "function") {
      handlers.set("tools/list", async (request, extra) => {
        ctx.sync();
        const res = await origList(request, extra);
        res.tools = res.tools.filter((tool) => available(tool.name));
        for (const t of res?.tools || []) {
          if (t?.inputSchema && typeof t.inputSchema === "object") delete t.inputSchema.$schema;
          if (t?.name && !t.annotations) {
            if (READ_ONLY_ANNOTATION_TOOLS.has(t.name)) {
              t.annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
            } else if (NON_DESTRUCTIVE_MIXED_TOOLS.has(t.name)) {
              t.annotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
            } else {
              t.annotations = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
            }
          }
        }
        return res;
      });
    }
    const origCall = handlers?.get("tools/call");
    if (typeof origCall === "function") {
      handlers.set("tools/call", async (request, extra) => {
        ctx.sync();
        const toolName = String(request?.params?.name || "");
        const toolArgs = (request?.params?.arguments && typeof request.params.arguments === "object")
          ? request.params.arguments
          : {};
        const t0 = Date.now();

        // 仅提示当前用户实际可见的工具，避免通过拼写建议泄漏禁用项。
        if (!available(toolName)) {
          const hints = suggestToolName(toolName.slice(0, 128), [...registered].filter(available));
          auditLogger.log("unavailable_tool", {}, { ok: false, principal: requestPrincipal, requestId });
          return { isError: true, structuredContent: { ok: false, status: 404, code: "TOOL_UNAVAILABLE" },
            content: [{ type: "text", text: "工具不可用" + (hints.length ? "，可尝试 " + hints.join(", ") : "") }] };
        }
        if (!IS_WIN && WINDOWS_ONLY_OCR_TOOLS.has(toolName)) {
          const msg = `[平台能力] "${toolName}" uses Windows WinRT OCR / .NET imaging and requires Windows 10/11. All code, search, shell, script, multi-agent dispatch, DevTools browser, OAuth 2.1, and memory tools work natively on ${process.platform}.`;
          auditLogger.log(toolName, { unsupportedPlatform: process.platform }, { ok: false, durationMs: Date.now() - t0, blockedBy: "platform", principal: requestPrincipal });
          return { content: [{ type: "text", text: msg }], isError: true };
        }
        if (!IS_WIN && CUA_TOOLS.has(toolName) && (!config.cuaDriverPath || !fs.existsSync(config.cuaDriverPath))) {
          const msg = `[平台能力] "${toolName}" requires cua-driver (configured in config.json -> cuaDriverPath). On ${process.platform}, use browser_devtools for browser automation or configure a compatible cua-driver binary.`;
          auditLogger.log(toolName, { missingCuaDriver: process.platform }, { ok: false, durationMs: Date.now() - t0, blockedBy: "platform", principal: requestPrincipal });
          return { content: [{ type: "text", text: msg }], isError: true };
        }

        const policyCheck = checkToolPolicy(toolName, toolArgs, policy());
        if (!policyCheck.allowed) {
          auditLogger.log(toolName, { blocked: policyCheck.reason }, { ok: false, durationMs: Date.now() - t0, blockedBy: "policy", principal: requestPrincipal });
          return {
            content: [{ type: "text", text: policyCheck.reason }],
            structuredContent: { ok: false, code: policyCheck.code || "POLICY_BLOCKED", status: policyCheck.status || 403, tool: toolName, message: policyCheck.reason },
            isError: true
          };
        }

        const parent = mcpCallContext.getStore();
        const parentEvent = parent?.toolName === "run_pipeline" ? parent.event : null;
        const callCtx = { toolName, detail: null, requestId, principal: requestPrincipal, parentEvent,
          clientId: requestContext.policy?.clientId, clientRoots: requestContext.policy?.allowedRoots };
        const release = acquireResourceLock(toolName, requestPrincipal);
        // 避免并发操作交叉控制同一个桌面或浏览器。
        if (!release) {
          auditLogger.log(toolName, {}, {ok:false, blockedBy:"resource", principal:requestPrincipal, requestId});
          return {isError: true, structuredContent: {status:409, code:"RESOURCE_BUSY"},
            content:[{type:"text", text:"设备正在使用，请稍后重试"}]};
        }
        let rawRes;
        try {
          rawRes = await mcpCallContext.run(callCtx, () => origCall(request, extra));
        } finally {
          release();
        }
        const shieldOn = config.secretShield !== false;
        const { result, redactedCount } = sanitizeToolResponse(rawRes, { enabled: shieldOn });
        auditLogger.log(toolName, callCtx.detail ?? { argKeys: Object.keys(toolArgs).slice(0, 12) }, {
          ok: !result?.isError,
          durationMs: Date.now() - t0,
          redactedCount,
          principal: requestPrincipal,
          requestId
        });
        return result;
      });
    }
    // SDK 内部接口变动时禁止在没有策略包装的情况下启动。
    if (!origList || !origCall) { throw new Error("MCP SDK 工具接口不兼容"); }
    server.pilot = {
      list: () => handlers.get("tools/list")({ method: "tools/list", params: {} }, {}),
      call: (name, args, signal) => handlers.get("tools/call")({ method: "tools/call", params: { name, arguments: args } }, { signal })
    };
  } catch (error) {
    throw new Error("无法安装 MCP 工具权限校验", { cause: error });
  }

  return server;
}
