// Gemini Pilot Hub - 声明式工具注册工具箱。
// SPDX-License-Identifier: AGPL-3.0-only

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
