// Gemini Pilot Hub - 声明式工具注册工具箱。
// SPDX-License-Identifier: AGPL-3.0-only

// 桥接进程的工作目录可能与 Hub 不同，传给它的文件参数须使用校验后的绝对路径。
const BRIDGE_PATHS = new Set([
  "path", "file", "filePath", "file_path", "image_path", "launch_path", "destination_root",
  "outputPath", "output_path", "outputDirPath", "output_dir", "savePath", "save_path", "dir",
  "requestFilePath", "responseFilePath", "screenshot_out_file", "tracePath", "reportPath"
]);
// 多文件选择需要逐个校验，任一项越界时不调用驱动。
const BRIDGE_PATH_LISTS = new Set(["paths", "files", "filePaths", "file_paths"]);

/** 对浏览器和桌面桥接的文件参数及嵌套步骤应用请求主体的目录限制，保留非文件参数。 */
export function resolveBridgePaths(args, resolvePath) {
  // 组合动作和观察参数可以嵌套，按原有数组顺序传给驱动。
  if (Array.isArray(args)) { return args.map(item => resolveBridgePaths(item, resolvePath)); }
  if (!args || typeof args !== "object") { return args; }
  const resolved = { ...args };
  for (const [key, value] of Object.entries(args)) {
    // 指针轨迹也使用 path 字段，坐标数组不参与文件解析。
    if (BRIDGE_PATHS.has(key) && typeof value === "string") {
      resolved[key] = resolvePath(value);
    } else if (BRIDGE_PATH_LISTS.has(key)) {
      // 上传接口同时兼容单个路径和路径列表。
      resolved[key] = Array.isArray(value) ? value.map(item => resolvePath(item)) : resolvePath(value);
    } else if (value && typeof value === "object") {
      // 先检查全部内层参数，防止前面的动作已执行后才发现后续路径被拒绝。
      resolved[key] = resolveBridgePaths(value, resolvePath);
    }
  }
  return resolved;
}

export function replyText(text) {
  return { content: [{ type: "text", text: String(text ?? "") }] };
}

export function replyJson(data) {
  return replyText(JSON.stringify(data ?? null, null, 2));
}

export function replyError(tag, err) {
  const message = err instanceof Error ? (err.message || String(err)) : String(err ?? "unknown error");
  return { content: [{ type: "text", text: `[${tag}] ${message}` }], isError: true };
}

export function defineTool(server, { name, description, inputSchema, annotations, run }) {
  const handler = async (args = {}, ...extra) => {
    try {
      return await run(args, ...extra);
    } catch (err) {
      return replyError(name, err);
    }
  };
  if (annotations === undefined) server.tool(name, description, inputSchema, handler);
  else server.tool(name, description, inputSchema, handler, { annotations });
  return handler;
}
