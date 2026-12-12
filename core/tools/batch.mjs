// Gemini Pilot Hub - 模块化 MCP 运行时。
// SPDX-License-Identifier: AGPL-3.0-only
import { getAppContext } from "../server/app-context.mjs";
import { defineTool, replyError, replyJson, replyText } from "./toolkit.mjs";

export function registerBatchTools(server) {
  const ctx = getAppContext();
  const {
    path, z, locateRipgrepBinary, readManyFiles, patchManyFiles, outlineManyFiles, searchManyQueries, assembleProjectSnapshot, executeChecks, APP_VERSION, recordAudit, resolveAllowedPath, checkpointStore
  } = ctx;
  const config = ctx.configProxy;
  const updateState = ctx.updateStateProxy;
  defineTool(server, {
    name: "batch_read",
    description: "一次请求批量读取多个文件或行区间。",
    inputSchema:
      {
        items: z.array(z.object({
          filePath: z.string().describe("文件路径"),
          startLine: z.number().int().min(1).optional().default(1),
          endLine: z.number().int().min(1).optional()
        })).min(1).max(10).describe("待读取的文件与行区间列表"),
        maxTotalChars: z.number().int().min(1000).max(24000).optional().default(12000)
      },
    run: async ({ items, maxTotalChars }) => {
        recordAudit("batch_read", { count: items.length, maxTotalChars });
        const res = readManyFiles(items, resolveAllowedPath, { maxTotalChars });
        return replyJson(res);
      }
  });

  defineTool(server, {
    name: "batch_edit",
    description: "一次请求批量编辑多个文件，失败时整体回滚。",
    inputSchema:
      {
        edits: z.array(z.object({
          filePath: z.string().describe("文件路径"),
          target: z.string().describe("目标对象"),
          replacement: z.string().describe("替换内容"),
          replaceAll: z.boolean().optional().default(false),
          fuzzyMatch: z.boolean().optional().default(true),
          expectedSha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional()
        })).min(1).max(20).describe("要原子应用的编辑列表"),
        dryRun: z.boolean().optional().default(false).describe("仅预览不写入"),
        rollbackOnFail: z.boolean().optional().default(true).describe("校验失败时回滚全部改动"),
        verify: z.object({
          command: z.string().describe("命令内容"),
          cwd: z.string().optional().describe("工作目录"),
          timeoutSec: z.number().int().min(5).max(55).optional().default(30)
        }).optional().describe("编辑后校验命令，仅实际写入时执行")
      },
    run: async ({ edits, dryRun, rollbackOnFail, verify }) => {
        recordAudit("batch_edit", { count: edits.length, dryRun, hasVerify: Boolean(verify), rollbackOnFail });
        const res = patchManyFiles(edits, resolveAllowedPath, { dryRun, rollbackOnFail, checkpointStore });
        if (!dryRun && verify?.command) {
          try {
          const vCwd = verify.cwd ? resolveAllowedPath(verify.cwd) : path.dirname(resolveAllowedPath(edits[0].filePath));
          const checkRes = await executeChecks(
            [{ name: "verify", command: verify.command, cwd: vCwd, timeoutSec: verify.timeoutSec || 30 }],
            resolveAllowedPath,
            { timeoutSec: verify.timeoutSec || 30 }
          );
          res.verify = checkRes.results[0];
          } catch (error) {
            // 校验进程无法启动或目录失效也必须进入回滚分支。
            res.verify = { ok: false, error: error.message };
          }
          if (!res.verify?.ok) {
            res.ok = false;
            res.error = "编辑后校验失败。";
            if (rollbackOnFail && res.checkpoint?.checkpointId) {
              try {
                res.rollback = checkpointStore.restoreCheckpoint({ checkpointId: res.checkpoint.checkpointId, resolveAllowedPath });
              } catch (error) {
                res.rollback = { ok: false, error: error?.message || String(error) };
              }
            }
          }
        }
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }], isError: res.ok === false };
      }
  });

  defineTool(server, {
    name: "batch_outline",
    description: "一次请求批量提取多个代码文件的结构大纲。",
    inputSchema:
      {
        filePaths: z.array(z.string()).min(1).max(40).describe("文件路径列表"),
        maxItemsPerFile: z.number().int().min(5).max(200).optional().default(60),
        maxTotalChars: z.number().int().min(1000).max(24000).optional().default(12000)
      },
    run: async ({ filePaths, maxItemsPerFile, maxTotalChars }) => {
        recordAudit("batch_outline", { count: filePaths.length, maxTotalChars });
        const res = outlineManyFiles(filePaths, resolveAllowedPath, { maxItemsPerFile, maxTotalChars });
        return replyJson(res);
      }
  });


  // 批量搜索、并行校验与项目快照工具：

  defineTool(server, {
    name: "batch_search",
    description: "一次请求批量执行多个只读搜索任务。",
    inputSchema:
      {
        queries: z.array(z.object({
          kind: z.enum(["grep", "find", "git"]),
          rootDir: z.string().describe("根目录"),
          query: z.string().optional().describe("查询内容"),
          pattern: z.string().optional().describe("匹配模式"),
          fileGlob: z.string().optional(),
          isRegex: z.boolean().optional(),
          caseSensitive: z.boolean().optional(),
          contextLines: z.number().int().min(0).max(5).optional(),
          filesOnly: z.boolean().optional(),
          mode: z.enum(["status", "diff_stat", "log"]).optional().describe("运行模式"),
          maxResults: z.number().int().min(1).max(100).optional()
        })).min(1).max(10),
        maxTotalChars: z.number().int().min(1000).max(24000).optional().default(12000)
      },
    run: async ({ queries, maxTotalChars }) => {
        recordAudit("batch_search", { count: queries.length, maxTotalChars });
        const res = await searchManyQueries(queries, resolveAllowedPath, { maxTotalChars, rgPath: locateRipgrepBinary(config.rgPath || "") });
        return replyJson(res);
      }
  });

  defineTool(server, {
    name: "project_bootstrap",
    description: "生成项目上下文快照，包含目录、Git 与文档摘要。",
    inputSchema:
      {
        projectDir: z.string().describe("项目目录"),
        maxChars: z.number().int().min(2000).max(24000).optional().default(14000)
      },
    run: async ({ projectDir, maxChars }) => {
        const resolved = resolveAllowedPath(projectDir);
        recordAudit("project_bootstrap", { resolved });
        const homeDir = process.env.USERPROFILE || process.env.HOME || "";
        const defaultMemDir = path.join(homeDir, ".gemini", "config", "plugins", "agy-memory", "memory");
        const memoryPath = config.memoryFilePath || path.join(defaultMemDir, "MEMORY.md");
        const sidecarPath = path.join(path.dirname(memoryPath), "MEMORY.gemini.md");
        const res = await assembleProjectSnapshot(resolved, { memoryPath, sidecarPath, maxChars });
        if (updateState.updateAvailable) {
          res.updateNotice = `New Gemini Pilot Hub v${updateState.latest} is available (current v${APP_VERSION}). Update via 'git pull' or ${updateState.releaseUrl}`;
        }
        return replyJson(res);
      }
  });

  // MCP 中央中间件：

}
