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
    allowedRoots: [root], defaultCwd: root, defaultWorkspaceDir: root, loadGuard: { enabled: false },
    desktopNotifications: false, agents: { agy: {enabled:false}, gemini: {enabled:false} }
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

test("任务简报省略日志和工作目录，后续仍能从原游标取回完整输出", async () => {
    const task = ctx.startAsyncJob({ prefix:"pilot", exe:process.execPath, cwd:root, timeoutMs:15000,
        args:["-e", "process.stdout.write('中文'.repeat(4000));process.stderr.write('warning')"] });
    const options = { taskId:task.id, summaryOnly:true, raw:true, stdoutOffset:2 };
    const waited = body(await call("wait_task", { ...options, pollMs:200, maxWaitSec:10 }));
    const status = body(await call("get_task_status", options));
    const batch = body(await call("wait_task", { taskIds:[task.id], summaryOnly:true }));
    for (const report of [waited, status, batch.tasks[0]]) {
        assert.equal(report.status, "done");
        assert.equal(report.id, task.id);
        assert.equal(report.exitCode, 0);
        assert.equal(report.stdoutTotalChars, 8000);
        assert.equal(report.stderrTotalChars, 7);
        for (const key of ["output", "errors", "cwd", "nextStdoutOffset", "nextStderrOffset", "gitChanges"]) {
            assert.ok(!Object.hasOwn(report, key));
        }
    }
    const full = body(await call("get_task_status", { ...options, summaryOnly:false }));
    assert.equal(full.output, "中文".repeat(3999));
    assert.equal(full.errors, "warning");
});

test("流水线在失败终态、异常退出码或批量任务缺失时阻止后续写入", async () => {
    const target = path.join(root, "after-task.txt");
    const next = { tool:"write_file", arguments:{filePath:target, content:"next"} };
    const done = "pilot_success";
    ctx.storeTask({id:done, status:"done", exitCode:0});
    for (const status of ["failed","timeout","orphaned","cancelled","done"]) {
        const id = "pilot_bad_" + status;
        ctx.storeTask({id,status,exitCode:status === "done" ? 1 : null});
        for (const step of [
            {tool:"wait_task", arguments:{taskId:id}},
            {tool:"get_task_status", arguments:{taskId:id, summaryOnly:true}},
            {tool:"wait_task", arguments:{taskIds:[done,id], waitMode:"all", summaryOnly:true}}
        ]) {
            const result = await call("run_pipeline", {steps:[step, next]});
            assert.equal(body(result).invokedSteps, 1);
            assert.ok(result.isError);
            assert.ok(!fs.existsSync(target));
        }
    }
    for (const taskIds of [["pilot_missing"], [done, "pilot_missing"]]) {
        const wait = {tool:"wait_task", arguments:{taskIds}};
        const result = await call("run_pipeline", {steps:[wait, next]});
        assert.equal(body(result).failedSteps, 1);
        assert.ok(!fs.existsSync(target));
    }
    const pass = {tool:"wait_task", arguments:{taskId:done, summaryOnly:true}};
    assert.equal(body(await call("run_pipeline", {steps:[pass, next]})).completedSteps, 2);
    assert.equal(fs.readFileSync(target, "utf8"), "next");
    const retry = {tool:"get_task_status", arguments:{taskId:"pilot_bad_failed"}, continueOnError:true};
    const report = body(await call("run_pipeline", {steps:[retry, pass]}));
    assert.equal(report.invokedSteps, 2);
    assert.equal(report.failedSteps, 1);
});

test("人工接管时流水线返回明确标志并停在当前步骤", async () => {
    const result = await call("run_pipeline", { steps:[
        {tool:"browser_ask_user", arguments:{reason:"请确认测试页面"}},
        {tool:"load_guard_status"}
    ]});
    assert.equal(body(result).invokedSteps, 1);
    assert.equal(body(result).handoffRequired, true);
    assert.match(body(result).finalOutput, /请确认测试页面/);
    assert.ok(result.isError);
});

test("专用派发工具在解析工作目录或加载外部程序之前检查 Agent 开关", async () => {
    for (const name of ["dispatch_antigravity","dispatch_gemini_cli"]) {
        const result = await call(name, {prompt:"local check", workspaceDir:path.dirname(root)});
        assert.ok(result.isError);
        assert.match(result.content[0].text, /禁用/);
    }
});

test("自定义 Agent 仅展开模板原有占位符，保留任务正文和路径中的特殊字符", () => {
    const prompt = "示例 {{model}} {{cwd}} $& $$";
    const cwd = "work-$&-{{model}}";
    const args = ctx.expandAgentArguments(["--prompt={{prompt}}", "{{cwd}}", "{{model}}"], {
        prompt, cwd, model:"test-$$", modelFlag:"--model"
    });
    assert.deepEqual(args, ["--prompt=" + prompt, cwd, "test-$$"]);
});

test("带行号的文件正文、检索匹配与上下文均遮蔽配置凭据", async () => {
    const filePath = path.join(root, "sample-config.txt");
    const fake = "LocalFixture521text";
    const sample = "SG." + "a".repeat(22) + "." + "b".repeat(43);
    fs.writeFileSync(filePath, ["  password: " + fake, "label: keep-here", "SERVICE_API_KEY=" + fake, "mail " + sample].join("\n"));
    for (const [name, args] of [
        ["read_file", {filePath}],
        ["batch_read", {items:[{filePath}]}],
        ["grep_search", {rootDir:root, fileGlob:"sample-config.txt", query:"keep-here", contextLines:2}],
        ["grep_search", {rootDir:root, fileGlob:"sample-config.txt", query:"password|SERVICE_API_KEY|keep-here|mail", isRegex:true}]
    ]) {
        const result = await call(name, args);
        const output = result.content[0].text;
        assert.match(output, /keep-here/);
        assert.ok(!output.includes(fake) && !output.includes(sample), name);
        assert.match(output, /REDACTED/);
    }
});

test("浏览器和桌面桥接先校验嵌套文件参数，进程启动也须校验默认工作目录", async t => {
    const project = path.join(root, "bridge");
    fs.mkdirSync(project);
    const forbidden = path.join(root, "outside.txt");
    // 隔离外部驱动和进程启动，实际经过 SDK 参数解析、调用主体和路径策略。
    const echo = async (_action, args) => ({content:[{type:"text", text:JSON.stringify(args)}]});
    t.mock.method(ctx, "invokeBrowserBridge", echo);
    t.mock.method(ctx, "invokeDesktopBridge", echo);
    t.mock.method(ctx, "spawn", () => { throw new Error("意外的进程启动"); });
    t.mock.method(ctx, "runCapturedCommand", () => { throw new Error("意外的系统调用"); });
    const limited = buildToolServer({...ctx, IS_WIN:true}, {
        principal:"client:bridge", policy:{clientId:"bridge", allowedRoots:[project]}
    });
    t.after(() => limited.close());
    for (const [tool, args] of [
        ["browser_devtools", {action:"take_screenshot", args:{filePath:forbidden}}],
        ["browser_devtools", {action:"get_network_request", args:{responseFilePath:forbidden}}],
        ["browser_cua", {action:"download", args:{destination_root:root}}],
        ["browser_cua", {action:"set_input_files", args:{file_path:forbidden}}],
        ["desktop_window_control", {action:"launch_app", args:{launch_path:forbidden}}],
        ["desktop_run_steps", {steps:[{action:"read", args:{screenshot_out_file:forbidden}}]}],
        ["manage_process", {action:"start_detached", commandLine:"unused"}]
    ]) {
        const response = await limited.pilot.call(tool, args);
        assert.match(response.content[0].text, /allowedRoots/, tool);
        assert.ok(response.isError);
    }
    const relative = path.relative(process.cwd(), path.join(project, "image.png"));
    const allowed = await limited.pilot.call("browser_devtools", {action:"take_screenshot", args:{filePath:relative}});
    assert.equal(body(allowed).filePath, path.join(project, "image.png"));
});

test("不同 OAuth 客户端和独立路径各自读取任务，收紧项目目录后隐藏原任务", async t => {
    const principal = "oauth:demo";
    const oauth = buildToolServer(ctx, {principal});
    const other = buildToolServer(ctx, {principal:"oauth:other"});
    const restricted = buildToolServer(ctx, {principal:"client:demo", policy:{clientId:"demo", allowedRoots:[]}});
    t.after(() => Promise.all([oauth, other, restricted].map(srv => srv.close())));
    const job = ctx.mcpCallContext.run({principal}, () => ctx.startAsyncJob({
        prefix:"pilot", exe:process.execPath, cwd:root, timeoutMs:15000, args:["-e","console.log('private result')"]
    }));
    const report = await oauth.pilot.call("wait_task", {taskId:job.id, maxWaitSec:10, pollMs:200});
    assert.match(body(report).output, /private result/);
    for (const srv of [other, server, restricted]) {
        assert.ok((await srv.pilot.call("get_task_status", {taskId:job.id, summaryOnly:true})).isError);
        const result = await srv.pilot.call("list_tasks", {});
        assert.ok(!body(result).some(item => item.id === job.id));
    }
    ctx.storeTask({id:"past_project", status:"done", clientId:"demo", cwd:root, stdoutTail:"original output"});
    assert.ok((await restricted.pilot.call("get_task_status", {taskId:"past_project"})).isError);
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
