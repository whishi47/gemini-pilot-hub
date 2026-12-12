import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

// 独立数据目录，使用真实 SDK 和工具注册器，不读取用户当前配置。
const root = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-gateway-"));
process.env.GEMINI_PILOT_DATA_DIR = root;
fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({
    allowedRoots: [root], defaultCwd: root, defaultWorkspaceDir: root, loadGuard: { enabled: false }
}));
const { appContext: ctx } = await import("../core/server/app-context.mjs");
const { buildToolServer } = await import("../core/tools/index.mjs");
const server = buildToolServer(ctx);
const client = new Client({name: "pilot-test", version: "1"});
const [caller, target] = InMemoryTransport.createLinkedPair();
await server.connect(target);
await client.connect(caller);
test.after(async () => {
    await client.close();
    await server.close();
    fs.rmSync(root, {recursive: true, force: true});
});
const call = (name, args) => client.callTool({name, arguments: args});
const body = result => JSON.parse(result.content[0].text);

test("流水线逐步校验，按一次调用累计写入，工具组即时生效", async () => {
    const filePath = path.join(root, "pipeline.txt");
    const before = ctx.loadGuard.status();
    const steps = [
        { tool: "write_file", arguments: { filePath, content: "abc" } },
        { tool: "read_file", id: "read", arguments: { filePath } },
        { tool: "write_file", arguments: { filePath, content: "{{steps.read.text}}" } }
    ];
    const result = await call("run_pipeline", { steps });
    assert.equal(body(result).completedSteps, 3);
    const after = ctx.loadGuard.status();
    assert.equal(after.calls - before.calls, 1);
    assert.equal(after.writeBytes - before.writeBytes, 3 + fs.statSync(filePath).size);
    assert.match(fs.readFileSync(filePath, "utf8"), /1: abc/);
    ctx.config.securityProfile = "readonly";
    assert.equal((await call("run_pipeline", {steps})).isError, true);
    ctx.config.securityProfile = "power";
    ctx.config.enabledToolGroups = ["git"];
    assert.deepEqual((await client.listTools()).tools.map(t => t.name).sort(), ["git_action", "git_inspect"]);
    assert.equal((await call("read_file", { filePath })).isError, true);
    ctx.config.enabledToolGroups = [];
    assert.match((await call("read_fle", {})).content[0].text, /read_file/);
});

test("检索不能通过父目录读取受保护的配置，批量失败须中止流水线", async () => {
    const marker = "PILOT_PROTECTED_TEST";
    fs.writeFileSync(path.join(root, "config.json.orig"),marker);
    for (const contextLines of [0,1]) {
        const result = await call("grep_search",{rootDir:root,query:marker,contextLines});
        assert.equal(body(result).matches.length,0);
    }
    const result = await call("run_pipeline",{steps:[
        {tool:"batch_read",arguments:{items:[{filePath:path.join(root,"missing-file")}]}},
        {tool:"load_guard_status"}
    ]});
    assert.equal(body(result).invokedSteps,1);
    assert.ok(result.isError);
});
test("递归操作必须在写入前校验每个子路径", async () => {
    const sourcePath = path.join(root,"folder");
    const destPath = path.join(root,"copy");
    const blocked = path.join(sourcePath,"restricted.txt");
    fs.mkdirSync(sourcePath);
    fs.writeFileSync(blocked,"sample");
    ctx.config.blockedPaths = [blocked];
    try {
        for (const action of ["copy","move","delete"]) {
            assert.equal((await call("fs_manage",{action,sourcePath,destPath})).isError,true);
            assert.equal(fs.existsSync(destPath),false);
            assert.equal(fs.readFileSync(blocked,"utf8"),"sample");
        }
    } finally { ctx.config.blockedPaths = []; }
});

test("批量等待独立游标和磁盘终态，其他客户端的任务不可见", async () => {
    const one = {id:"pilot_alpha",status:"done",stdoutTail:"一二三",stderrTail:"abc"};
    const two = {id:"pilot_beta",status:"done",stdoutTail:"1234",stderrTail:"xyz"};
    const other = {id:"pilot_hidden",status:"done",clientId:"other",stdoutTail:"private"};
    for (const task of [one,two,other]) { ctx.storeTask(task); }
    fs.writeFileSync(path.join(ctx.TASKS_DIR,one.id + ".json"), JSON.stringify({...one,status:"failed"}));
    const response = body(await call("wait_task", {
        taskIds:[one.id,two.id,other.id], raw:true,
        offsets:{[one.id]:{stdoutOffset:1,stderrOffset:2},[two.id]:{stdoutOffset:3}}
    }));
    assert.equal(response.tasks[0].status,"failed");
    assert.equal(response.tasks[0].output,"二三");
    assert.equal(response.tasks[0].errors,"c");
    assert.equal(response.tasks[1].output,"4");
    assert.deepEqual(response.missingIds,[other.id]);
    assert.equal((await call("cancel_task",{taskId:other.id})).isError,true);
});

test("本实例启动的任务可取消，再次读取或取消保持终态", async () => {
    const task = ctx.startAsyncJob({prefix:"pilot",exe:process.execPath,cwd:root,
        args:["-e","setInterval(()=>{},1000)"],timeoutMs:30000});
    const result = body(await call("cancel_task",{taskId:task.id}));
    assert.equal(result.status,"cancelled");
    assert.ok(result.killed);
    assert.equal(body(await call("get_task_status",{taskId:task.id})).status,"cancelled");
    assert.equal(body(await call("cancel_task",{taskId:task.id})).status,"cancelled");
});

test("浏览器调试地址在尝试连接之前拒绝非回环目标", async () => {
    const res = await call("browser_devtools",{action:"list_pages",browserUrl:"https://example.invalid"});
    assert.ok(res.isError);
    assert.match(res.content[0].text,/回环/);
});

test("拒绝递归、歧义别名和未解析引用，裁剪后仍返回 JSON", async () => {
    const read = { tool: "load_guard_status" };
    for (const steps of [
        [{ tool: "run_pipeline" }], [{...read, id: "0"}], [{...read, id:"constructor"}],
        [{...read, id:"a"}, {...read, id:"a"}],
        [{ ...read, arguments: { a: "{{steps.missing.text}}" } }],
        [{ ...read, arguments: { a: "${steps.missing.text}" } }]
    ]) {
        assert.equal((await call("run_pipeline", {steps})).isError, true);
    }
    const out = await call("run_pipeline", {steps: Array(15).fill(read), maxOutputChars: 1000, returnAllSteps: true});
    assert.ok(out.content[0].text.length <= 1000);
    assert.equal(body(out).completedSteps, 15);
    assert.ok(body(out).outputTruncated);
});
