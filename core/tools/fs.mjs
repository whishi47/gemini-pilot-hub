// Gemini Pilot Hub - 模块化 MCP 运行时。
// SPDX-License-Identifier: AGPL-3.0-only
import { getAppContext } from "../server/app-context.mjs";
import { defineTool, replyError, replyJson, replyText } from "./toolkit.mjs";

export function registerFsTools(server) {
  const ctx = getAppContext();
  const {
    fs, path, z, applyTextPatch, performFilesystemTask, locatePaths, scanTextMatches, buildCodeSkeleton, locateRipgrepBinary, ripgrepScan, TRASH_DIR, fileReceipts, recordAudit, resolveAllowedPath, readTextRange
  } = ctx;
  const config = ctx.configProxy;
  const updateState = ctx.updateStateProxy;
  defineTool(server, {
    name: "list_dir",
    description: "列出指定目录下的文件与子目录。",
    inputSchema:
      {
        dirPath: z.string().describe("目录路径"),
        maxEntries: z.number().int().min(1).max(300).optional().default(100)
      },
    run: async ({ dirPath, maxEntries }) => {
        const resolved = resolveAllowedPath(dirPath);
        recordAudit("list_dir", resolved);
        if (!fs.existsSync(resolved)) {
          return replyError("list_dir", `Directory 不存在: ${resolved}`);
        }
        if (!fs.statSync(resolved).isDirectory()) {
          return replyError("list_dir", `Path is not a directory: ${resolved}`);
        }
        const entries = fs.readdirSync(resolved, { withFileTypes: true }).slice(0, maxEntries);
        const lines = entries.map((e) => `${e.isDirectory() ? "[DIR] " : "[FILE]"} ${e.name}`);
        return replyText(`Directory: ${resolved} (${lines.length} shown)\n\n${lines.join("\n")}`);
      }
  });

  defineTool(server, {
    name: "read_file",
    description: "按行区间读取本地文本文件，超大文件流式处理。",
    inputSchema:
      {
        filePath: z.string().describe("文件路径"),
        startLine: z.number().int().min(1).optional().default(1),
        endLine: z.number().int().min(1).optional().default(250)
      },
    run: async ({ filePath, startLine, endLine }) => {
        const resolved = resolveAllowedPath(filePath);
        recordAudit("read_file", { resolved, startLine, endLine });
        if (!fs.existsSync(resolved)) {
          return replyError("read_file", `File 不存在: ${resolved}`);
        }
        const res = readTextRange(resolved, startLine, endLine);
        const slice = res.lines.map((l, i) => `${res.startLine + i}: ${l}`).join("\n");
        const out = slice.length > config.maxOutputChars ? slice.slice(0, config.maxOutputChars) + "\n...[truncated]" : slice;
        return replyText(`File: ${resolved} (lines ${res.startLine}-${res.endLine}/${res.totalLines})\n\n${out}`);
      }
  });

  defineTool(server, {
    name: "write_file",
    description: "创建或覆盖本地文本文件，支持幂等与重复追加保护。",
    inputSchema:
      {
        filePath: z.string().describe("文件路径"),
        content: z.string().describe("文本内容"),
        append: z.boolean().optional().default(false),
        idempotencyKey: z.string().optional().describe("幂等键")
      },
    run: async ({ filePath, content, append, idempotencyKey }) => {
        const resolved = resolveAllowedPath(filePath);
        recordAudit("write_file", { resolved, len: content.length, append, ...(idempotencyKey ? { idempotencyKey } : {}) });
        const op = append ? "write_file:append" : "write_file:overwrite";
        const dupCheck = (append || idempotencyKey)
          ? fileReceipts.checkDuplicate({ op, filePath: resolved, payload: content, idempotencyKey })
          : { duplicate: false, key: "", payloadHash: "" };
        if (dupCheck.duplicate) {
          return replyJson({
                ok: true,
                changed: false,
                duplicateOf: dupCheck.priorReceipt.id,
                filePath: resolved,
                receipt: dupCheck.priorReceipt,
                note: "Skipped duplicate write retry because file still matches prior receipt."
              });
        }
        const bytesBefore = fs.existsSync(resolved) ? fs.statSync(resolved).size : 0;
        const sha256Before = fileReceipts.computeFileSha256(resolved);
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        if (append) {
          fs.appendFileSync(resolved, content, "utf8");
        } else {
          fs.writeFileSync(resolved, content, "utf8");
        }
        const bytesAfter = fs.statSync(resolved).size;
        const sha256After = fileReceipts.computeFileSha256(resolved);
        const receipt = fileReceipts.record({
          op,
          filePath: resolved,
          sha256Before,
          sha256After,
          bytesBefore,
          bytesAfter,
          changed: sha256Before !== sha256After,
          key: dupCheck.key,
          payloadHash: dupCheck.payloadHash
        });
        return {
          content: [{
            type: "text",
            text: `${append ? "Appended" : "Wrote"} ${content.length} chars to ${resolved} (receipt: ${receipt.id}, sha256: ${sha256After?.slice(0, 12)})`
          }]
        };
      }
  });

  defineTool(server, {
    name: "edit_file",
    description: "精确替换文本内容，保留原有换行与 BOM，支持模糊匹配。",
    inputSchema:
      {
        filePath: z.string().describe("文件路径"),
        target: z.string().describe("目标对象"),
        replacement: z.string().describe("替换内容"),
        replaceAll: z.boolean().optional().default(false).describe("全部替换"),
        dryRun: z.boolean().optional().default(false).describe("仅预览不写入"),
        fuzzyMatch: z.boolean().optional().default(true).describe("模糊匹配"),
        idempotencyKey: z.string().optional().describe("幂等键")
      },
    run: async ({ filePath, target, replacement, replaceAll, dryRun, fuzzyMatch, idempotencyKey }) => {
        const resolved = resolveAllowedPath(filePath);
        recordAudit("edit_file", { resolved, replaceAll, dryRun, fuzzyMatch, targetLen: target.length, repLen: replacement.length });
        let dupCheck = { duplicate: false, key: "", payloadHash: "" };
        if (!dryRun && idempotencyKey) {
          dupCheck = fileReceipts.checkDuplicate({ op: "edit_file", filePath: resolved, payload: `${target}\0${replacement}`, idempotencyKey });
          if (dupCheck.duplicate) {
            return replyJson({ ok: true, changed: false, duplicateOf: dupCheck.priorReceipt.id, filePath: resolved, receipt: dupCheck.priorReceipt });
          }
        }
        const sha256Before = !dryRun ? fileReceipts.computeFileSha256(resolved) : null;
        const res = applyTextPatch({ filePath: resolved, target, replacement, replaceAll, dryRun, fuzzyMatch });
        if (res.ok && !dryRun) {
          const sha256After = fileReceipts.computeFileSha256(resolved);
          const receipt = fileReceipts.record({
            op: "edit_file",
            filePath: resolved,
            sha256Before,
            sha256After,
            bytesBefore: res.bytesBefore,
            bytesAfter: res.bytesAfter,
            changed: sha256Before !== sha256After,
            key: dupCheck.key,
            payloadHash: dupCheck.payloadHash
          });
          res.receiptId = receipt.id;
          res.sha256After = sha256After?.slice(0, 16);
        }
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
          isError: !res.ok
        };
      }
  });

  defineTool(server, {
    name: "find_files",
    description: "按通配符递归查找文件，自动排除常见目录。",
    inputSchema:
      {
        rootDir: z.string().describe("根目录"),
        pattern: z.string().optional().default("*").describe("匹配模式"),
        maxResults: z.number().int().min(1).max(300).optional().default(100),
        excludeDirs: z.array(z.string()).optional().default([]).describe("排除目录")
      },
    run: async ({ rootDir, pattern, maxResults, excludeDirs }) => {
        const resolved = resolveAllowedPath(rootDir);
        recordAudit("find_files", { resolved, pattern, maxResults });
        const res = locatePaths({ rootDir: resolved, pattern, maxResults, excludeDirs });
        return replyJson(res);
      }
  });

  defineTool(server, {
    name: "grep_search",
    description: "在指定目录中搜索文本内容或正则匹配。",
    inputSchema:
      {
        rootDir: z.string().describe("根目录"),
        query: z.string().describe("查询内容"),
        isRegex: z.boolean().optional().default(false),
        caseSensitive: z.boolean().optional().default(false),
        fileGlob: z.string().optional().default("*").describe("文件通配符"),
        maxResults: z.number().int().min(1).max(200).optional().default(80),
        excludeDirs: z.array(z.string()).optional().default([]),
        contextLines: z.number().int().min(0).max(5).optional().default(0).describe("上下文行数"),
        filesOnly: z.boolean().optional().default(false).describe("仅返回文件")
      },
    run: async ({ rootDir, query, isRegex, caseSensitive, fileGlob, maxResults, excludeDirs, contextLines, filesOnly }) => {
        const resolved = resolveAllowedPath(rootDir);
        recordAudit("grep_search", { resolved, query, isRegex, fileGlob, maxResults, contextLines, filesOnly });
        const rgPath = (!contextLines || contextLines === 0) ? locateRipgrepBinary(config.rgPath || "") : null;
        let res = null;
        if (rgPath) {
          res = ripgrepScan({ rgPath, rootDir: resolved, query, isRegex, caseSensitive, fileGlob, maxResults, excludeDirs, filesOnly });
        }
        if (!res) {
          res = scanTextMatches({ rootDir: resolved, query, isRegex, caseSensitive, fileGlob, maxResults, excludeDirs, contextLines, filesOnly });
        }
        return replyJson(res);
      }
  });

  defineTool(server, {
    name: "code_outline",
    description: "提取单个代码文件的结构大纲，降低上下文占用。",
    inputSchema:
      {
        filePath: z.string().describe("文件路径"),
        maxItems: z.number().int().min(10).max(500).optional().default(200)
      },
    run: async ({ filePath, maxItems }) => {
        const resolved = resolveAllowedPath(filePath);
        recordAudit("code_outline", { resolved, maxItems });
        const res = buildCodeSkeleton(resolved, { maxItems, maxChars: 12000 });
        return replyJson(res);
      }
  });

  defineTool(server, {
    name: "fs_manage",
    description: "管理文件与目录，支持移动、复制、删除与备份恢复。",
    inputSchema:
      {
        action: z.enum(["move", "copy", "delete", "mkdir", "restore_backup"]),
        sourcePath: z.string().describe("源路径"),
        destPath: z.string().optional().describe("目标路径"),
        overwrite: z.boolean().optional().default(false),
        backupOnDelete: z.boolean().optional().default(true).describe("删除时是否备份")
      },
    run: async ({ action, sourcePath, destPath, overwrite, backupOnDelete }) => {
        recordAudit("fs_manage", { action, sourcePath, destPath, overwrite, backupOnDelete });
        const res = performFilesystemTask({
          action,
          sourcePath,
          destPath,
          overwrite,
          backupOnDelete,
          trashDir: TRASH_DIR,
          resolveAllowedPath
        });
        return replyJson(res);
      }
  });

}
