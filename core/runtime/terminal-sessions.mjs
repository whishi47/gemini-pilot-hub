// SPDX-License-Identifier: AGPL-3.0-only
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { Script } from "node:vm";
import { killProcessHierarchy } from "../server/process-utils.mjs";

// 只允许固定解释器，用户输入仅写入已授权会话的标准输入。
const WINDOWS = process.platform === "win32";
// Windows PowerShell 5 在 -Command - 初始化时已锁定系统代码页，显式按 UTF-8 读取每个 JSON 命令。
const PS_READER = [
    "[Console]::InputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
    "$OutputEncoding=[Console]::OutputEncoding",
    "$pilotReader=[IO.StreamReader]::new([Console]::OpenStandardInput(),[Text.Encoding]::UTF8)",
    "while ($null -ne ($pilotLine=$pilotReader.ReadLine())) { try { . ([scriptblock]::Create(($pilotLine | ConvertFrom-Json).input)) | Out-Default } catch { [Console]::Error.WriteLine($_.Exception.Message) } }"
].join(";");
const RUNTIMES = {
    node: [process.execPath, "-i"],
    python: [WINDOWS ? "python.exe" : "python3", "-u", "-i"],
    bash: ["bash", "--noprofile", "--norc", "-s"],
    powershell: [WINDOWS ? "powershell.exe" : "pwsh", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", PS_READER]
};
// 单会话最多缓存约 256K 个字符，避免后台持续输出耗尽内存。
const MAX_BUFFER = 262144;
// 仅运行固定表达式，限制用户正则的单次匹配时间。
const MATCH = new Script("pattern.test(text)");

/** 聚合标准输出和错误流，持续使用解码器处理跨数据块的多字节字符。 */
function capture(session, stream) {
    stream.setEncoding("utf8").on("data", chunk => {
        const clean = stripVTControlCharacters(chunk).replace(/^#< CLIXML.*$/gm, "")
            .replace(/<Objs\b[^>]*>[\s\S]*?<\/Objs>/g, xml =>
                [...xml.matchAll(/<S S="Error">([^<]*)<\/S>/g)].map(m => m[1].replaceAll("_x000D__x000A_", "\n")).join(""));
        session.buffer = (session.buffer + clean).slice(-MAX_BUFFER);
        session.total += clean.length;
        session.lastOutput = Date.now();
    });
}

/** 返回实际消费到的游标，客户端即使在进程退出后仍可取完最后几页。 */
function page(session, args, status) {
    const origin = session.total - session.buffer.length;
    const requested = args.offset ?? session.cursor;
    const offset = Math.min(session.total, Math.max(origin, requested));
    const start = offset - origin;
    let output = session.buffer.slice(start, start + (args.maxChars ?? 12000));
    // UTF-16 高代理项留在下一页，避免拆开 emoji。
    if (/[\uD800-\uDBFF]$/.test(output)) { output = output.slice(0, -1); }
    session.cursor = offset + output.length;
    return { ok: !["timeout", "cancelled", "cleanup_failed"].includes(status), sessionId: session.id, status,
        offset, nextOffset: session.cursor, hasMore: session.cursor < session.total, dropped: requested < origin,
        output, exitCode: session.child.exitCode, cleanupConfirmed: session.cleaned };
}

/** 创建进程级会话管理器，按调用主体隔离。idleMs 为无人使用后的回收期限。 */
export function createTerminalSessionManager({ idleMs = 300000 } = {}) {
    const sessions = new Map();

    async function close(session) {
        clearTimeout(session.timer);
        session.cleaned = await killProcessHierarchy(session.child.pid, session.child, true);
        // 未确认退出时保留句柄，以便再次清理。
        if (session.cleaned) { sessions.delete(session.id); }
        else { arm(session); }
    }

    function arm(session) {
        clearTimeout(session.timer);
        session.timer = setTimeout(() => void close(session), idleMs);
        session.timer.unref();
    }

    async function start(owner, args) {
        // 限制并发解释器数量，启动失败时不占用名额。
        if (sessions.size >= 16) { throw new Error("终端数量已达上限"); }
        const runtime = args.runtime ?? (WINDOWS ? "powershell" : "bash");
        const [exe, ...argv] = RUNTIMES[runtime];
        const child = spawn(exe, argv, {
            shell: false, windowsHide: true, detached: !WINDOWS, cwd: args.cwd,
            env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1", NODE_DISABLE_COLORS: "1", TERM: "dumb" }
        });
        const session = { id: randomUUID(), owner, child, runtime, total: 0, buffer: "", cursor: 0 };
        sessions.set(session.id, session);
        capture(session, child.stdout);
        capture(session, child.stderr);
        child.stdin.on("error", err => { session.error = err.message; });
        child.on("error", err => { session.error = err.message; });
        child.once("close", () => { session.exited = true; });
        try {
            await once(child, "spawn");
        } catch (error) {
            sessions.delete(session.id);
            throw new Error(runtime + " 无法启动，请确认本机已安装该解释器", { cause: error });
        }
        return session;
    }

    /** 执行一次会话操作，等待命中、空闲、关闭或超时后按序读取。 */
    async function run(owner, args, signal) {
        const session = args.action === "start" ? await start(owner, args) : sessions.get(args.sessionId);
        // 对其他用户隐藏会话是否存在。
        if (!session || session.owner !== owner) { throw new Error("找不到当前用户的终端"); }
        if (session.busy) { throw new Error("终端正忙，请等待上一操作完成"); }
        clearTimeout(session.timer);
        session.busy = true;
        try {
            if (args.action === "close") {
                await close(session);
                return page(session, args, session.cleaned ? "closed" : "cleanup_failed");
            }
            const pattern = args.expectRegex ? new RegExp(args.expectRegex, "mu") : null;
            const since = args.action === "send" ? session.total : (args.offset ?? session.cursor);
            const started = Date.now();
            const deadline = started + (args.timeoutMs ?? 10000);
            // send 接收一条命令，原始交互输入可显式关闭换行。
            if (args.action === "send") {
                if (session.exited || args.input === undefined) { throw new Error("终端已退出或缺少输入"); }
                const command = session.runtime === "powershell"
                    ? JSON.stringify({ input: args.input }) + "\n"
                    : args.input + (args.newline === false ? "" : "\n");
                session.child.stdin.write(command);
            }
            let status = "running";
            let checked = -1;
            while (true) {
                if (session.error) { throw new Error(session.error); }
                const text = session.buffer.slice(Math.max(0, since - session.total + session.buffer.length));
                // 只在收到新内容时执行匹配，避免轮询重复编译上下文。
                if (pattern && checked !== session.total) {
                    checked = session.total;
                    if (MATCH.runInNewContext({pattern, text}, {timeout: 250})) { status = "matched"; break; }
                }
                if (session.exited) { status = "exited"; break; }
                // 普通读取立即返回；发送后或显式等待时才等待安静窗口。
                if (!pattern && args.action === "read" && args.idleReadyMs == null) { break; }
                const quiet = Date.now() - Math.max(started, session.lastOutput || 0);
                if (!pattern && quiet >= (args.idleReadyMs ?? 300)) { status = "idle"; break; }
                if (signal?.aborted || Date.now() >= deadline) {
                    status = signal?.aborted ? "cancelled" : "timeout";
                    await close(session);
                    break;
                }
                await sleep(40);
            }
            return page(session, args, status);
        } finally {
            session.busy = false;
            if (sessions.has(session.id)) { arm(session); }
        }
    }
    return { run, closeAll: () => Promise.all([...sessions.values()].map(close)) };
}
