// Gemini Pilot Hub - 安全流水线 MCP 工具。
// SPDX-License-Identifier: AGPL-3.0-only
import { getAppContext } from "../server/app-context.mjs";
import { runPipeline } from "../runtime/pipeline-ops.mjs";
import { defineTool } from "./toolkit.mjs";

/**
 * 注册声明式多步骤工具编排能力。
 * @param {object} server MCP Server 实例
 * @param {{invokeInternalTool: Function, isToolAvailable: Function}} options 内部调用与工具可用性检查
 */
export function registerPipelineTools(server, { invokeInternalTool, isToolAvailable }) {
  const { z, recordAudit, configProxy } = getAppContext();
  defineTool(server, {
    name: "run_pipeline",
    description: "在一次 MCP 请求中按顺序执行 1-15 个已注册工具，并安全引用前序步骤结果。",
    inputSchema: {
      steps: z.array(z.object({
        id: z.string().optional().describe("步骤别名，可用于 {{steps.alias.json.field}} 引用"),
        tool: z.string().min(1).describe("已注册的工具名称"),
        arguments: z.record(z.string(), z.any()).optional().default({}).describe("工具参数，支持 {{steps.0.text}} 或 {{steps.alias.json.field}}"),
        continueOnError: z.boolean().optional().default(false)
      })).min(1).max(15),
      stopOnError: z.boolean().optional().default(true),
      returnAllSteps: z.boolean().optional().default(false),
      maxOutputChars: z.number().int().min(1000).max(48000).optional().default(24000)
    },
    run: async ({ steps, stopOnError, returnAllSteps, maxOutputChars }, extra) => {
      recordAudit("run_pipeline", { stepCount: steps.length, tools: steps.map((step) => step.tool).slice(0, 15) });
      return runPipeline({
        steps,
        stopOnError,
        returnAllSteps,
        maxOutputChars: Math.min(maxOutputChars, Number(configProxy.maxOutputChars) || maxOutputChars),
        invokeInternalTool,
        isToolAvailable,
        signal: extra?.signal
      });
    }
  });
}
