// SPDX-License-Identifier: AGPL-3.0-only
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inspectToolchain } from "./runtime/system-inspect.mjs";
import { TOOL_GROUPS } from "./tools/tool-groups.mjs";

/** 只读检查当前环境、安装依赖和配置，输出不包含令牌、用户路径或连接地址。 */
export async function runDoctor() {
    const core = path.dirname(fileURLToPath(import.meta.url));
    const installed = core.split(path.sep).includes("node_modules");
    const dataDir = process.env.GEMINI_PILOT_DATA_DIR || (installed ? path.join(os.homedir(), ".gemini-pilot-hub") : core);
    const configPath = path.join(dataDir, "config.json");
    const checks = { node: Number(process.versions.node.split(".")[0]) >= 20 };
    for (const dep of ["zod", "@modelcontextprotocol/sdk/server/mcp.js"]) {
        try { await import(dep); checks[dep] = true; }
        catch { checks[dep] = false; }
    }
    const configured = fs.existsSync(configPath);
    // 首次启动之前配置可不存在，已有配置必须可解析且不使用占位凭据。
    if (configured) {
        try {
            const cfg = JSON.parse(fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, ""));
            checks.roots = cfg.allowAllPaths === true || Boolean(cfg.allowedRoots?.length && cfg.allowedRoots.every(p => fs.existsSync(p)));
            checks.auth = cfg.authMode === "oauth2" || Boolean(cfg.secretPath && !cfg.secretPath.includes("REPLACE_"));
            checks.profile = ["standard", "readonly", "power"].includes(cfg.securityProfile === undefined ? "power" : cfg.securityProfile);
            checks.groups = (cfg.enabledToolGroups ?? []).every(name => Object.hasOwn(TOOL_GROUPS, name));
        } catch { checks.config = false; }
    }
    return { ok: Object.values(checks).every(Boolean), platform: process.platform, version: process.version,
        configured, checks, optional: inspectToolchain(), windowsOcr: process.platform === "win32" };
}

// 仅直接运行命令行入口时打印结果，供 CI 按退出码判断。
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    const status = await runDoctor();
    console.log(JSON.stringify(status, null, 2));
    process.exitCode = status.ok ? 0 : 1;
}
