// SPDX-License-Identifier: AGPL-3.0-only
// 使用独立数据目录和真实工具注册器，测试不会连接正在运行的 Hub。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-review-"));
const data = path.join(root, "data");
const project = path.join(root, "reviewproject");
fs.mkdirSync(project);
fs.mkdirSync(data);
process.env.GEMINI_PILOT_DATA_DIR = data;
fs.writeFileSync(path.join(data, "config.json"), JSON.stringify({
    disableUpdateCheck: true, allowedRoots: [project], defaultCwd: project,
    defaultWorkspaceDir: project, loadGuard: { enabled: false }
}));
const { appContext: ctx } = await import("../core/server/app-context.mjs");
const { buildToolServer } = await import("../core/tools/index.mjs");
const { handleRestToolCall } = await import("../core/server/openapi-entry.mjs");
const { startReceiptLedger } = await import("../core/security.mjs");
const { applyTextPatch, writeUtf8File, withFileLocks } = await import("../core/runtime/fs-ops.mjs");
const server = buildToolServer(ctx);
const client = (clientId, securityProfile = "standard") => buildToolServer(ctx, {
    principal: "client:" + clientId, policy: { clientId, securityProfile, enabledToolGroups: ["core"] }
});
const first = client("first");
const second = client("second");
const reader = client("reader", "readonly");
const signal = new AbortController().signal;
const call = (srv, name, args) => srv.pilot.call(name, args, signal);
const body = response => JSON.parse(response.content[0].text);
const digest = value => crypto.createHash("sha256").update(value).digest("hex");
test.after(async () => {
    await Promise.all([server, first, second, reader].map(srv => srv.close()));
    fs.rmSync(root, { recursive: true, force: true });
});

test("旧请求重放不覆盖中间写入，也不重复追加", async () => {
    for (const append of [true, false]) {
        const filePath = path.join(project, "retry-" + append);
        const write = content => call(first, "write_file", { filePath, content, append, idempotencyKey: content });
        assert.ok(!(await write("A")).isError);
        assert.ok(!(await write("B")).isError);
        const retried = await write("A");
        assert.ok(retried.isError || body(retried).duplicateOf);
        assert.equal(fs.readFileSync(filePath, "utf8"), append ? "AB" : "B");
    }
});

test("相同追加按客户端隔离，同一客户端重复提交仍去重", async () => {
    for (const idempotencyKey of ["shared", undefined]) {
        const filePath = path.join(project, "clients-" + idempotencyKey);
        const args = {filePath, content: "Z", append: true, idempotencyKey};
        for (const srv of [first, first, second, second]) {
            assert.ok(!(await call(srv, "write_file", args)).isError);
        }
        assert.equal(fs.readFileSync(filePath, "utf8"), "ZZ");
    }
});

test("已启动的另一份回执账本可以看见刚落盘的回执", () => {
    const a = startReceiptLedger({ dataDir: data });
    const b = startReceiptLedger({ dataDir: data });
    const filePath = path.join(project, "receipt");
    const args = { op: "write_file:append", filePath, payload: "a", idempotencyKey: "q" };
    const check = a.checkDuplicate(args);
    fs.writeFileSync(filePath, "a");
    a.record({ ...args, ...check, sha256After: digest("a"), changed: true });
    assert.ok(b.checkDuplicate(args).duplicate);
});

test("追加遇到外部进程同时追加时保留对方内容", t => {
    const filePath = path.join(project, "simultaneous");
    fs.writeFileSync(filePath, "A");
    const read = fs.readFileSync;
    let injected = false;
    // 在取得基线之后插入独立写入，确定性覆盖竞争窗口。
    t.mock.method(fs, "readFileSync", function (file, ...args) {
        const result = read(file, ...args);
        if (file === filePath && !injected) {
            injected = true;
            fs.appendFileSync(filePath, "B");
        }
        return result;
    });
    try {
        writeUtf8File({filePath, content: "C", append: true, expectedSha256: digest("A")});
        assert.equal(read(filePath, "utf8"), "ABC");
    } catch (error) {
        assert.match(error.message, /冲突/);
        assert.equal(read(filePath, "utf8"), "AB");
    }
    assert.ok(injected);
});

test("单文件校验失败时保留用户后续保存的内容", t => {
    const filePath = path.join(project, "rollback");
    fs.writeFileSync(filePath, "base");
    const rename = fs.renameSync;
    let injected = false;
    t.mock.method(fs, "renameSync", (from, to) => {
        rename(from, to);
        // 只在第一次提交后模拟用户保存，保证二次回滚会被测试捕获。
        if (to === filePath && !injected) {
            injected = true;
            fs.writeFileSync(filePath, "newer");
        }
    });
    assert.throws(() => applyTextPatch({filePath, target: "base", replacement: "edited",
        verify: true, rollbackOnFail: true}), /冲突/);
    assert.equal(fs.readFileSync(filePath, "utf8"), "newer");
});

test("其他实例拥有的存活进程不能被标为已取消", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},1500)"], {windowsHide:true, stdio:"ignore"});
    const closed = once(child, "close");
    try {
        await once(child, "spawn");
        const taskId = "review_foreign";
        ctx.storeTask({id:taskId, pid:child.pid, status:"running", stdoutTail:"", stderrTail:""});
        const r = await call(server, "cancel_task", {taskId});
        assert.ok(r.isError);
        assert.equal(body(r).ok, false);
        assert.equal(ctx.fetchTask(taskId).status, "running");
        assert.ok(process.kill(child.pid, 0));
    } finally {
        await closed;
    }
});

test("清理失败或异常时保留取消句柄供重试", async () => {
    const taskId = "review_cleanup";
    ctx.storeTask({id:taskId, status:"running", stdoutTail:"", stderrTail:""});
    const cancel = async () => ({killed:false});
    ctx.activeTaskCancels.set(taskId, cancel);
    const result = await call(server, "cancel_task", {taskId});
    assert.ok(result.isError);
    assert.equal(ctx.activeTaskCancels.get(taskId), cancel);
    assert.equal(ctx.fetchTask(taskId).status, "running");
    ctx.activeTaskCancels.set(taskId, async () => { throw new Error("simulated"); });
    assert.ok((await call(server, "cancel_task", {taskId})).isError);
    assert.equal(ctx.fetchTask(taskId).status, "running");
    ctx.activeTaskCancels.delete(taskId);
});

test("活跃写锁不抢占，异常退出的持有者不永久阻塞文件", async () => {
    const filePath = path.join(project, "lease.txt");
    const write = () => withFileLocks([filePath], () => fs.writeFileSync(filePath, "ok"));
    withFileLocks([filePath], () => assert.throws(write, /写入冲突/));
    // 本测试启动的短命子进程已自然结束，用它的编号模拟异常退出留下的锁。
    const proc = spawn(process.execPath, ["--version"], {windowsHide:true, stdio:"ignore"});
    await once(proc, "close");
    const key = ["win32","darwin"].includes(process.platform) ? filePath.toLowerCase() : filePath;
    const lock = path.join(data, "edit_backups", ".write-locks", digest(key) + ".lock");
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, proc.pid + "-" + crypto.randomUUID()), "");
    write();
    assert.equal(fs.readFileSync(filePath, "utf8"), "ok");
    assert.ok(!fs.existsSync(lock));
});

test("单读、批读与流水线统一遮蔽短值及嵌套凭据，保留可解析 JSON", async () => {
    const filePath = path.join(project, "settings.json");
    const items = [{filePath}];
    const fake = crypto.randomBytes(12).toString("hex");
    const short = crypto.randomBytes(4).toString("hex");
    fs.writeFileSync(filePath, JSON.stringify({nested:{password:fake, token:short}, label:"visible"}, null, 2));
    for (const [tool, args] of [["read_file", {filePath}], ["batch_read", {items}],
        ["run_pipeline", {steps:[{tool:"batch_read", arguments:{items}}]}]]) {
        const response = await call(server, tool, args);
        assert.ok(!response.isError);
        const text = response.content[0].text;
        assert.ok(!text.includes(fake) && !text.includes(short));
        assert.match(text, /visible/);
        if (tool !== "read_file") { assert.ok(body(response)); }
    }
});

test("只读及写入暂停时不允许恢复工具重置共享窗口或创建检查点", async () => {
    const before = ctx.loadGuard.status().calls;
    const count = fs.readdirSync(ctx.CHECKPOINT_DIR).length;
    for (const action of ["checkpoint", "reset", "checkpoint_and_reset"]) {
        assert.equal((await call(reader, "load_guard_recover", {action})).structuredContent?.status, 403);
    }
    ctx.config.pauseWrites = true;
    try {
        assert.equal((await call(server, "load_guard_recover", {action:"reset"})).structuredContent?.status, 423);
    } finally { ctx.config.pauseWrites = false; }
    assert.equal(ctx.loadGuard.status().calls, before);
    assert.equal(fs.readdirSync(ctx.CHECKPOINT_DIR).length, count);
    assert.ok(body(await call(server, "load_guard_recover", {action:"reset"})).reset);
});

test("检查点仅创建者可见、可恢复", async () => {
    const filePath = path.join(project, "private.txt");
    fs.writeFileSync(filePath, "before");
    const batch = body(await call(first, "batch_edit", {edits:[{filePath,target:"before",replacement:"after"}]}));
    const {checkpointId} = batch.checkpoint;
    const restore = {action:"restore_checkpoint",checkpointId};
    const list = async srv => body(await call(srv,"fs_manage",{action:"list_checkpoints"})).checkpoints;
    assert.ok((await list(first)).some(p => p.checkpointId === checkpointId));
    assert.ok(!(await list(second)).some(p => p.checkpointId === checkpointId));
    assert.ok((await call(second, "fs_manage", restore)).isError);
    const sourcePath = batch.checkpoint.files[0].backupPath;
    assert.ok((await call(second, "fs_manage", {action:"restore_backup",sourcePath})).isError);
    assert.equal(fs.readFileSync(filePath, "utf8"), "after");
    assert.ok(!(await call(first, "fs_manage", restore)).isError);
    assert.equal(fs.readFileSync(filePath, "utf8"), "before");
});

test("同一任务的并发取消共用一次清理，超时任务确认退出后才发布终态", async () => {
    const start = timeoutMs => ctx.startAsyncJob({prefix:"review",exe:process.execPath, cwd:project,
        args:["-e","setTimeout(()=>{}, 8000)"], timeoutMs});
    const task = start(5000);
    const cancel = ctx.activeTaskCancels.get(task.id);
    const pending = cancel();
    assert.equal(cancel(), pending);
    assert.equal(ctx.fetchTask(task.id).status, "running");
    assert.ok((await pending).killed);
    assert.equal(ctx.fetchTask(task.id).status, "cancelled");
    assert.ok(!ctx.activeTaskCancels.has(task.id));
    const timeout = start(250);
    const deadline = Date.now() + 6000;
    // 轮询仅限本测试启动的短任务，允许慢速 CI 等待系统回收进程树。
    while (ctx.fetchTask(timeout.id).status === "running" && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 40));
    }
    const finalTask = ctx.fetchTask(timeout.id);
    assert.equal(finalTask.status, "timeout");
    assert.equal(finalTask.cleanupConfirmed, true);
    assert.ok(!ctx.activeTaskCancels.has(timeout.id));
});

test("未授权 memory 工具组的项目快照不读取私有记忆", async () => {
    const folder = path.join(data, "client-data", "reader");
    fs.mkdirSync(folder, {recursive:true});
    fs.writeFileSync(path.join(folder, "MEMORY.md"), "reviewproject example-note");
    const result = await call(reader, "project_bootstrap", {projectDir: project});
    assert.deepEqual(body(result).memoryHits, []);
});

test("直接及流水线图片落盘按实际字节统计，失败不计写入", async () => {
    const source = path.join(project, "source.png");
    fs.writeFileSync(source, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"));
    for (const pipeline of [false,true]) {
        const args = {source,destPath:path.join(project, "saved-" + pipeline + ".png")};
        const save = () => pipeline ? call(server, "run_pipeline", {steps:[{tool:"save_image_asset",arguments:args}]})
            : call(server, "save_image_asset", args);
        const before = ctx.loadGuard.status().writeBytes;
        assert.ok(!(await save()).isError);
        assert.ok((await save()).isError);
        assert.equal(ctx.loadGuard.status().writeBytes - before, fs.statSync(args.destPath).size);
    }
});

test("流水线携带内部策略状态，REST 直接和嵌套写入均返回 423", async () => {
    const args = {filePath:path.join(project, "paused"),content:"blocked"};
    ctx.config.pauseWrites = true;
    try {
        const direct = await handleRestToolCall(server, "write_file", args, signal);
        const pipe = await handleRestToolCall(server, "run_pipeline", {steps:[{tool:"write_file",arguments:args}]}, signal);
        assert.equal(direct.status, 423);
        assert.equal(pipe.status, direct.status);
        assert.equal(pipe.result.structuredContent.code, "WRITES_PAUSED");
        assert.ok(!fs.existsSync(args.filePath));
    } finally { ctx.config.pauseWrites = false; }
});

test("纯 Node 文件模式按不同文件计算上限及截断标记", async () => {
    const rootDir = path.join(project, "search");
    fs.mkdirSync(rootDir);
    const search = async () => body(await call(server,"grep_search",{rootDir, query:"needle", contextLines:1, filesOnly:true, maxResults:2}));
    for (const name of ["a","b"]) {
        fs.writeFileSync(path.join(rootDir,name+".txt"), "needle\nneedle\nneedle\n");
    }
    const result = await search();
    assert.deepEqual(result.matches.sort(), ["a.txt","b.txt"]);
    assert.equal(result.matchCount, 2);
    assert.equal(result.truncated, false);
    fs.writeFileSync(path.join(rootDir,"c.txt"), "needle");
    assert.ok((await search()).truncated);
});
