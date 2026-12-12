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
