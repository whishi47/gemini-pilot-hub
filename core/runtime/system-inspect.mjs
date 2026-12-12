// SPDX-License-Identifier: AGPL-3.0-only
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execBuffered } from "../server/process-utils.mjs";

// 系统查询使用固定可执行文件和参数，不接受命令文本。
const win = process.platform === "win32";
const mac = process.platform === "darwin";
const commands = win ? {
    processes: ["tasklist.exe", "/FO", "CSV", "/NH"],
    ports: ["netstat.exe", "-ano"],
    scheduled_tasks: ["schtasks.exe", "/Query", "/FO", "CSV", "/NH"]
} : {
    processes: ["ps", "-eo", "pid,comm"],
    ports: mac ? ["lsof", "-nP", "-iTCP", "-sTCP:LISTEN"] : ["ss", "-lnt"],
    scheduled_tasks: mac ? ["launchctl", "list"] : ["systemctl", "list-timers", "--no-pager", "--no-legend"]
};

/** 只检查常见程序是否存在，不执行用户目录下的脚本。 */
export function inspectToolchain() {
    const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
    const extensions = win ? [".exe", ".cmd", ".bat"] : [""];
    return Object.fromEntries(["node", "git", "rg", "python", "python3", "bash", "pwsh"].map(name => [
        name, dirs.some(dir => extensions.some(ext => fs.existsSync(path.join(dir, name + ext))))
    ]));
}

/** 获取本机概览或指定资源信息，文件请求逐项校验并去重，返回受限行数。 */
export async function systemInspect({action, paths = [], limit = 60}, resolvePath) {
    if (action === "overview") {
        return { ok: true, platform: process.platform, arch: process.arch, node: process.version,
            cpus: os.availableParallelism(), freeBytes: os.freemem(), totalBytes: os.totalmem(), uptime: os.uptime() };
    }
    if (action === "toolchain") { return { ok: true, tools: inspectToolchain() }; }
    // 缺少系统工具时提供降级原因，不启动任意 shell。
    if (Object.hasOwn(commands, action)) {
        const [exe, ...args] = commands[action];
        try {
            const binary = win ? path.join(process.env.SystemRoot, "System32", exe) : exe;
            const {stdout} = await execBuffered(binary, args, {timeout: 6000, shell: false, encoding: "buffer"});
            const utf8 = stdout.toString("utf8");
            const text = win && utf8.includes("\uFFFD") ? new TextDecoder("gb18030").decode(stdout) : utf8;
            const rows = text.split(/\r?\n/).filter(Boolean);
            return {ok: true, items: rows.slice(0, limit), truncated: rows.length > limit};
        } catch (error) {
            return {ok: false, unavailable: exe, reason: error.code || "UNSUPPORTED"};
        }
    }
    const unique = new Map();
    for (const raw of paths) {
        const file = resolvePath(raw);
        unique.set(win ? file.toLowerCase() : file, file);
    }
    if (!unique.size) { throw new Error("请提供 paths"); }
    const items = [];
    for (const file of unique.values()) {
        // 大目录只读取请求页所需条目。
        if (action === "directory") {
            const names = [];
            for await (const item of await fs.promises.opendir(file)) {
                names.push(item.name);
                if (names.length > limit) { break; }
            }
            items.push({file, names: names.slice(0, limit), truncated: names.length > limit});
        } else if (action === "disk") {
            const stats = fs.statfsSync(file);
            items.push({file, availableBytes: stats.bavail * stats.bsize, totalBytes: stats.blocks * stats.bsize});
        } else {
            const stat = fs.statSync(file);
            items.push({file, directory: stat.isDirectory(), bytes: stat.size, modifiedAt: stat.mtime.toISOString()});
        }
    }
    return {ok: true, items};
}
