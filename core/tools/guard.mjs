// Gemini Pilot Hub - 模块化 MCP 运行时。
// SPDX-License-Identifier: AGPL-3.0-only
import { getAppContext } from "../server/app-context.mjs";
import { defineTool, replyError, replyJson, replyText } from "./toolkit.mjs";

export function registerGuardTools(server) {
  const ctx = getAppContext();
  const {
    z, recordAudit, loadGuard, writeRecoveryPoint
  } = ctx;
  const config = ctx.configProxy;
  const updateState = ctx.updateStateProxy;
  defineTool(server, {
    name: "load_guard_status",
    description: "查看本地五分钟负载窗口指标与当前状态。",
    inputSchema:
      {},
    run: async () => {
        const snapshot = loadGuard.status();
        recordAudit("load_guard_status", snapshot);
        return replyJson({ ok: true, localOnly: true, ...snapshot, config: config.loadGuard });
      }
  });

  defineTool(server, {
    name: "load_guard_recover",
    description: "保存恢复检查点，并可重置本地负载窗口。",
    inputSchema:
      {
        action: z.enum(["checkpoint", "reset", "checkpoint_and_reset"]).optional().default("checkpoint_and_reset"),
        reason: z.string().max(200).optional().default("manual recovery"),
        summary: z.string().max(8000).optional().default("")
      },
    run: async ({ action, reason, summary }) => {
        const before = loadGuard.status();
        const recent = loadGuard.recent(12);
        const checkpoint = writeRecoveryPoint({ reason, summary, before, recent });
        const reset = action === "reset" || action === "checkpoint_and_reset" ? loadGuard.reset(reason) : null;
        const after = loadGuard.status();
        recordAudit("load_guard_recover", {
          action,
          reason,
          checkpointId: checkpoint.checkpointId,
          checkpointPath: checkpoint.filePath,
          before,
          after,
          reset: Boolean(reset)
        });
        return replyJson({
              ok: true,
              localOnly: true,
              action,
              checkpointId: checkpoint.checkpointId,
              checkpointPath: checkpoint.filePath,
              reset: Boolean(reset),
              before,
              after,
              next: reset
                ? "本地窗口已清空；请把 checkpoint 摘要带入新一轮。Gemini 云端历史仍需由客户端自行结束/compact。"
                : "检查点已保存；如要解除硬暂停，请再次以 action=reset 或 checkpoint_and_reset 调用。"
            });
      }
  });

}
