// SPDX-License-Identifier: AGPL-3.0-only
import { APP_VERSION } from "../version.mjs";
import fs from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";

// 只接入管理员显式启用的 stdio 服务，不从请求参数接收可执行命令或环境变量。
const NAME = /^[a-zA-Z0-9_-]{1,80}$/;
const RECURSIVE = new Set(["mcp_hub", "run_pipeline"]);
const bounds = (value, fallback, max) => Math.min(max, Math.max(100, Number(value) || fallback));

function catalog(config, resolvePath) {
    const entries = new Map();
    const collect = servers => {
        for (const [name, spec] of Object.entries(servers ?? {})) {
            // 禁用项和 URL 型服务不启动子进程。
            if (!NAME.test(name) || !spec?.command || spec.enabled === false) { continue; }
            if (entries.has(name)) { throw new Error("外部服务名称重复"); }
            entries.set(name, spec);
        }
    };
    collect(config.servers);
    // 配置文件由本机管理员指定，逐一校验路径，拒绝扫描任意工作目录。
    for (const file of config.configFiles ?? []) {
        const source = resolvePath(file);
        if (fs.statSync(source).size > 1048576) { throw new Error("外部服务配置过大"); }
        const doc = JSON.parse(fs.readFileSync(source, "utf8").replace(/^\uFEFF/, ""));
        collect(doc.mcpServers);
    }
    return entries;
}

/** 按调用身份复用 stdio 连接，失败三次暂停一分钟。凭据与错误输出不透传给客户端。 */
export function createMcpHubManager() {
    const connections = new Map();
    const failures = new Map();
    const pending = new Set();

    async function close(key, item) {
        clearTimeout(item.timer);
        item.closing = true;
        if (connections.get(key) === item) { connections.delete(key); }
        await item.transport.close();
    }

    function failed(key) {
        const prev = failures.get(key);
        const count = prev?.until > Date.now() ? prev.count + 1 : 1;
        failures.set(key, {count, until: Date.now() + 60000});
    }

    async function connect(key, spec, config, signature, resolvePath) {
        const args = spec.args ?? [];
        // 本机命令固定在受信配置；通过 SDK 默认白名单继承最小环境。
        const validArgs = Array.isArray(args) && args.every(value => typeof value === "string");
        if (!validArgs || typeof spec.command !== "string") { throw new Error("无效的 stdio 配置"); }
        if ([spec.command, ...args].some(s => /(?:gemini-pilot-hub(?:-server)?|mcp-server\.mjs)$/i.test(path.basename(s)))) {
            throw new Error("禁止递归启动本 Hub");
        }
        const transport = new StdioClientTransport({
            command: spec.command, args, cwd: spec.cwd ? resolvePath(spec.cwd) : undefined,
            stderr: "ignore", env: {GEMINI_PILOT_CHILD:"1"}
        });
        const client = new Client({name:"gemini-pilot-connector", version: APP_VERSION});
        const item = {client, transport, signature};
        let timer;
        try {
            const timeout = bounds(config.connectTimeoutMs, 5000, 20000);
            await Promise.race([
                client.connect(transport, {timeout}),
                new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("连接超时")), timeout); })
            ]);
            if (client.getServerVersion()?.name === "gemini-pilot-hub") { throw new Error("递归连接"); }
            connections.set(key, item);
            client.onclose = () => {
                // 自然崩溃才计入失败次数，主动回收不计入。
                if (!item.closing && connections.get(key) === item) {
                    connections.delete(key);
                    clearTimeout(item.timer);
                    failed(key);
                }
            };
            return item;
        } catch (error) {
            await close(key, item);
            throw new Error("连接失败或超时", {cause:error});
        } finally {
            clearTimeout(timer);
        }
    }

    /** catalog 不启动进程，tools 读取工具目录，call 直接调用已配置的外部工具。 */
    async function run(config, owner, args, resolvePath, signal) {
        if (config?.enabled !== true || process.env.GEMINI_PILOT_CHILD === "1") {
            throw new Error("外部 MCP 聚合未启用或禁止递归");
        }
        const entries = catalog(config, resolvePath);
        if (args.action === "catalog") { return {ok:true, servers:[...entries.keys()]}; }
        const spec = entries.get(args.server);
        if (!spec) { throw new Error("未知的外部服务"); }
        if (RECURSIVE.has(args.tool)) { throw new Error("禁止递归调用"); }
        if (args.action === "call" && !args.tool) { throw new Error("缺少外部工具名"); }
        const key = JSON.stringify([owner, args.server]);
        const signature = createHash("sha256").update(JSON.stringify(spec)).digest("hex");
        const last = failures.get(key);
        // 重连也受熔断限制，避免失败后反复创建子进程。
        if (last?.count >= 3 && last.until > Date.now()) { throw new Error("外部服务熔断中，请稍后重试"); }
        if (pending.has(key)) { throw new Error("外部服务正忙"); }
        let item = connections.get(key);
        if (!item && connections.size + pending.size >= 16) { throw new Error("连接数达到上限"); }
        pending.add(key);
        try {
            if (item && (item.signature !== signature || args.action === "reconnect")) {
                await close(key, item);
                item = null;
            }
            item ??= await connect(key, spec, config, signature, resolvePath);
            clearTimeout(item.timer);
            const options = {timeout:bounds(config.callTimeoutMs, 15000, 55000), signal};
            let result;
            if (args.action === "call") {
                const response = await item.client.callTool({name:args.tool, arguments:args.arguments ?? {}}, undefined, options);
                result = {content:response.content, isError: Boolean(response.isError)};
                if (response.structuredContent) { result.structuredContent = response.structuredContent; }
            } else {
                const page = await item.client.listTools({cursor:args.cursor}, options);
                result = {ok:true, tools:page.tools.filter(tool => !RECURSIVE.has(tool.name)), nextCursor:page.nextCursor};
            }
            failures.delete(key);
            item.timer = setTimeout(() => void close(key, item), bounds(config.idleMs, 120000, 600000));
            item.timer.unref();
            return result;
        } catch (error) {
            failed(key);
            if (item) { await close(key, item); }
            throw new Error("外部 MCP 连接或调用失败，请检查本地配置与超时", {cause:error});
        } finally {
            pending.delete(key);
        }
    }
    return {run, closeAll: () => Promise.all([...connections].map(([key, item]) => close(key, item)))};
}
