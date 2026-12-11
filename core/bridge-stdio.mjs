// Gemini Pilot Hub - STDIO MCP 桥接基类。
// SPDX-License-Identifier: AGPL-3.0-only
import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const RECONNECT_HINT = /closed|EPIPE|EOF|not connected|transport|timed?\s*out|timeout/i;

export function withoutUndefined(value) {
  return Object.fromEntries(Object.entries(value || {}).filter(([, item]) => item !== undefined));
}

export class StdioMcpBridge {
  constructor({ label, clientName, clientVersion, structuredTextTools = [], onClose = () => {} }) {
    this.label = label;
    this.clientName = clientName;
    this.clientVersion = clientVersion;
    this.structuredTextTools = new Set(structuredTextTools);
    this.onClose = onClose;
    this.client = null;
    this.transport = null;
    this.connecting = null;
    this.serverVersion = null;
    this.stderrTail = "";
    this.mode = "disconnected";
    this.attachedUrl = null;
  }

  get connected() {
    return Boolean(this.client);
  }

  #appendStderr(chunk) {
    this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-2048);
  }

  #note() {
    return this.stderrTail.trim() ? ` | stderr: ${this.stderrTail.trim().slice(-400)}` : "";
  }

  reset() {
    const previous = this.transport;
    this.client = null;
    this.transport = null;
    this.serverVersion = null;
    this.mode = "disconnected";
    this.attachedUrl = null;
    if (previous) previous.close().catch(() => {});
  }

  async planConnection() {
    throw new Error(`${this.label}: 子类必须实现 planConnection()`);
  }

  async #connect(options = {}) {
    if (this.client) return this.client;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const plan = await this.planConnection(options);
      if (!plan.command || !fs.existsSync(plan.command)) {
        throw new Error(`${this.label}: 可执行文件不存在：${plan.command}`);
      }
      this.stderrTail = "";
      const nextTransport = new StdioClientTransport({
        command: plan.command,
        args: plan.args,
        env: { ...process.env },
        stderr: "pipe"
      });
      if (nextTransport.stderr) nextTransport.stderr.on("data", (chunk) => this.#appendStderr(chunk));

      const nextClient = new Client(
        { name: this.clientName, version: this.clientVersion },
        { capabilities: {} }
      );
      nextTransport.onclose = () => {
        if (this.transport === nextTransport) this.reset();
      };
      nextTransport.onerror = (error) => {
        console.error(`[${this.label}] 连接异常：${error?.message || error}`);
      };

      try {
        await nextClient.connect(nextTransport);
      } catch (error) {
        nextTransport.close().catch(() => {});
        const note = this.stderrTail.trim() ? ` | stderr: ${this.stderrTail.trim().slice(-600)}` : "";
        throw new Error(`${error?.message || error}${note}`);
      }
      this.client = nextClient;
      this.transport = nextTransport;
      this.serverVersion = nextClient.getServerVersion?.()?.version || "unknown";
      this.mode = plan.mode || "connected";
      this.attachedUrl = plan.attachedUrl || null;
      console.error(`[${this.label}] 已连接服务端 ${this.serverVersion}（模式 ${this.mode}）`);
      return nextClient;
    })();

    try {
      return await this.connecting;
    } catch (error) {
      this.reset();
      throw error;
    } finally {
      this.connecting = null;
    }
  }

  #normalizeResponse(response) {
    const content = Array.isArray(response.content) && response.content.length
      ? [...response.content]
      : [{ type: "text", text: JSON.stringify(response) }];
    if (response.structuredContent !== undefined && response.structuredContent !== null) {
      const text = content.filter((block) => block?.type === "text").map((block) => block.text || "").join("\n");
      const shouldAppend = this.structuredTextTools.size > 0 || /\bstructuredContent\b/i.test(text);
      if (shouldAppend) {
        const serialized = JSON.stringify(response.structuredContent, null, 2);
        if (serialized.length <= 16000) content.push({ type: "text", text: serialized });
      }
    }
    return {
      content,
      ...(response.structuredContent !== undefined ? { structuredContent: response.structuredContent } : {}),
      isError: Boolean(response.isError)
    };
  }

  async invokeOnce(toolName, rawArgs = {}, timeoutMs = 60000, options = {}) {
    const client = await this.#connect(options);
    const response = await client.callTool(
      { name: toolName, arguments: withoutUndefined(rawArgs) },
      undefined,
      { timeout: timeoutMs }
    );
    return this.#normalizeResponse(response);
  }

  async invoke(toolName, rawArgs = {}, timeoutMs = 60000, options = {}) {
    try {
      return await this.invokeOnce(toolName, rawArgs, timeoutMs, options);
    } catch (error) {
      const message = error?.message || String(error);
      if (RECONNECT_HINT.test(message)) this.reset();
      return {
        content: [{ type: "text", text: `[${this.label} 调用 ${toolName} 失败] ${message}${this.#note()}` }],
        isError: true
      };
    }
  }

  statusBase() {
    return {
      connected: this.connected,
      serverVersion: this.serverVersion,
      attachMode: this.mode,
      attachedUrl: this.attachedUrl,
      stderrTail: this.stderrTail.slice(-400)
    };
  }
}
