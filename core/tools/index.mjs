// Gemini Pilot Hub - 模块化 MCP 运行时。
// SPDX-License-Identifier: AGPL-3.0-only
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getAppContext } from "../server/app-context.mjs";
import { registerDesktopTools } from "./desktop.mjs";
import { registerGuardTools } from "./guard.mjs";
import { registerBatchTools } from "./batch.mjs";
import { registerGitTools } from "./git.mjs";
import { registerFsTools } from "./fs.mjs";
import { registerBrowserTools } from "./browser.mjs";
import { registerAgentTools } from "./agent.mjs";
import { registerExecTools } from "./exec.mjs";

export function buildToolServer(ctx, requestContext = {}) {
  const { fs, recordAudit, renderGateNotice, attachGateNotice, loadGuard, pilotLogger, IS_STDIO_MODE, APP_VERSION, auditLogger, checkToolPolicy, sanitizeToolResponse, mcpCallContext, IS_WIN } = ctx;
  const config = ctx.configProxy;
  const requestPrincipal = requestContext.principal || (IS_STDIO_MODE ? "stdio" : "http");
  const requestId = requestContext.requestId || "";
  const server = new McpServer({
    name: "gemini-pilot-hub",
    version: APP_VERSION
  });

  const rawTool = server.tool.bind(server);
  server.tool = (...args) => {
    const toolName = args[0];
    // MCP SDK 在带 annotations 的工具注册中会把选项对象放在处理函数之后，
    // 不能固定取最后一个参数，否则该工具会绕过统一的负载门阀与日志包装。
    const handlerIdx = args.findLastIndex((item) => typeof item === "function");
    const origHandler = args[handlerIdx];
    if (typeof origHandler === "function") {
      args[handlerIdx] = async (...hArgs) => {
        const t0 = Date.now();
        ctx.sync();
        const guardToken = loadGuard.begin(toolName, hArgs[0] || {});
        if (guardToken.blocked) {
          const snapshot = guardToken.snapshot;
          recordAudit("load_guard_block", { tool: toolName, calls: snapshot.calls, inputChars: snapshot.inputChars, responseChars: snapshot.responseChars, writeBytes: snapshot.writeBytes, durationMs: snapshot.durationMs, reasons: snapshot.hardReasons });
          return { content: [{ type: "text", text: renderGateNotice(snapshot, "hard", { blocked: true, toolName }) }] };
        }
        try {
          const result = await origHandler(...hArgs);
          const ms = Date.now() - t0;
          const snapshot = loadGuard.finish(guardToken, result);
          recordAudit("load_guard_metric", { tool: toolName, inputChars: guardToken.event?.inputChars || 0, outputChars: guardToken.event?.outputChars || 0, writeBytes: guardToken.event?.writeBytes || 0, latencyMs: guardToken.event?.latencyMs || ms, level: snapshot.level, calls: snapshot.calls, inputTotalChars: snapshot.inputChars, responseChars: snapshot.responseChars, durationMs: snapshot.durationMs });
          if (result?.isError) {
            const snippet = (result.content?.[0]?.text || "").replace(/\s+/g, " ").slice(0, 300);
            pilotLogger.logEvent("ERROR", "tool", `${toolName} failed (${ms}ms): ${snippet}`);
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
          recordAudit("load_guard_metric", { tool: toolName, inputChars: guardToken.event?.inputChars || 0, outputChars: guardToken.event?.outputChars || 0, writeBytes: guardToken.event?.writeBytes || 0, latencyMs: guardToken.event?.latencyMs || ms, level: snapshot.level, calls: snapshot.calls, inputTotalChars: snapshot.inputChars, responseChars: snapshot.responseChars, durationMs: snapshot.durationMs, error: true });
          pilotLogger.logEvent("ERROR", "tool", `${toolName} threw (${ms}ms): ${err?.message || err}`);
          throw err;
        }
      };
    }
    return rawTool(...args);
  };
  registerDesktopTools(server);
  registerGuardTools(server);
  registerBatchTools(server);
  registerGitTools(server);
  registerFsTools(server);
  registerBrowserTools(server);
  registerAgentTools(server);
  registerExecTools(server);
  const WINDOWS_ONLY_OCR_TOOLS = new Set(["desktop_ocr_find", "desktop_find_image"]);
  const CUA_TOOLS = new Set([
    "desktop_list_windows", "desktop_get_window_state", "desktop_get_desktop_state",
    "desktop_bring_to_front", "desktop_click", "desktop_drag", "desktop_type_text",
    "desktop_hotkey", "desktop_scroll", "desktop_clipboard", "desktop_run_steps",
    "desktop_window_control", "browser_cua"
  ]);
  const READ_ONLY_ANNOTATION_TOOLS = new Set([
    "list_dir", "read_file", "find_files", "grep_search", "code_outline",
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
        const res = await origList(request, extra);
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

        const policyCheck = checkToolPolicy(toolName, toolArgs, {
          readOnlyMode: Boolean(config.readOnlyMode),
          disableShell: Boolean(config.disableShell),
          securityProfile: config.securityProfile,
          pauseWrites: Boolean(config.pauseWrites)
        });
        if (!policyCheck.allowed) {
          auditLogger.log(toolName, { blocked: policyCheck.reason }, { ok: false, durationMs: Date.now() - t0, blockedBy: "policy", principal: requestPrincipal });
          return {
            content: [{ type: "text", text: policyCheck.reason }],
            structuredContent: { ok: false, code: policyCheck.code || "POLICY_BLOCKED", status: policyCheck.status || 403, tool: toolName, message: policyCheck.reason },
            isError: true
          };
        }

        const callCtx = { toolName, detail: null, requestId, principal: requestPrincipal };
        const rawRes = await mcpCallContext.run(callCtx, () => origCall(request, extra));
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
  } catch {}

  return server;
}
