import test from "node:test";
import assert from "node:assert/strict";
import { createTerminalSessionManager } from "../core/runtime/terminal-sessions.mjs";

test("真实 Node 会话保持变量，拒绝跨用户续读，分页不跳过内容并确认超时退出", async t => {
    const manager = createTerminalSessionManager();
    t.after(() => manager.closeAll());
    const { sessionId } = await manager.run("alice", { action: "start", runtime: "node", cwd: process.cwd() });
    const run = args => manager.run("alice", { sessionId, ...args });
    await assert.rejects(manager.run("bob", { action: "read", sessionId }));
    await run({ action: "send", input: "globalThis.answer = 42", expectRegex: "42" });
    const first = await run({ action: "send", input: "console.log('中文'.repeat(500), answer+1)", expectRegex: "43", maxChars: 200 });
    assert.equal(first.status, "matched");
    assert.ok(first.hasMore);
    const next = await run({ action: "read" });
    assert.equal(next.offset, first.nextOffset);
    assert.match(first.output + next.output, /中文.*43/);
    const timeout = await run({ action: "send", input: "void 0", expectRegex: "not-going-to-match", timeoutMs: 200 });
    assert.equal(timeout.status, "timeout");
    assert.equal(timeout.cleanupConfirmed, true);
});

test("当前平台原生终端的中文输入和变量跨轮保留", async t => {
    const manager = createTerminalSessionManager();
    t.after(() => manager.closeAll());
    const win = process.platform === "win32";
    const {sessionId} = await manager.run("local", {action: "start", cwd: process.cwd()});
    const run = (input, expectRegex) => manager.run("local", {action: "send", sessionId, input, expectRegex, idleReadyMs: 500});
    await run(win ? "$pilot='验证'" : "pilot='验证'");
    const result = await run(win ? "Write-Output $pilot" : "echo $pilot", "验证");
    assert.match(result.output, /验证/);
    assert.equal((await manager.run("local", {action: "close", sessionId})).cleanupConfirmed, true);
});
