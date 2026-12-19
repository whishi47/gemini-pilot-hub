import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {createMcpHubManager} from "../core/runtime/mcp-hub.mjs";

test("真实 stdio 子进程工具发现、直接调用、环境隔离与连接熔断", async t => {
    const manager = createMcpHubManager();
    t.after(async () => {
        delete process.env.PILOT_TEST_SECRET;
        await manager.closeAll();
    });
    process.env.PILOT_TEST_SECRET = "local-test";
    const config = {enabled:true, servers:{
        sample:{command:process.execPath,args:[path.join(path.dirname(fileURLToPath(import.meta.url)),"fixtures","stdio-peer.mjs")]},
        hung:{command:process.execPath,args:["-e","setInterval(()=>{},1000)"]}
    }};
    const run = args => manager.run(config,"alice",args,String);
    const response = await run({action:"tools", server:"sample"});
    assert.equal(response.tools[0].name,"probe");
    const result = await run({action:"call",server:"sample",tool:"probe"});
    assert.equal(result.content[0].text,"clean");
    await assert.rejects(run({action:"call",server:"sample",tool:"run_pipeline"}),/递归/);
    config.connectTimeoutMs = 200;
    for (let i=0;i<3;i++) {
        await assert.rejects(run({action:"tools", server:"hung"}),/连接/);
    }
    await assert.rejects(run({action:"tools", server:"hung"}),/熔断/);
    // 全量恢复仅清理当前调用者的连接，配置修复后按需启动，其他客户端仍受原有熔断保护。
    const bob = args => manager.run(config, "bob", args, String);
    config.connectTimeoutMs = 6000;
    config.servers.hung = config.servers.sample;
    await bob({action:"tools",server:"sample"});
    const reset = await bob({action:"reconnect"});
    assert.equal(reset.closed, 1);
    await assert.rejects(run({action:"tools", server:"hung"}),/熔断/);
    const recovered = await run({action:"reconnect"});
    assert.equal(recovered.closed, 1);
    assert.equal(recovered.reset, 1);
    assert.equal((await run({action:"tools",server:"hung"})).tools[0].name, "probe");
    assert.equal((await run({action:"reconnect",server:"sample"})).tools[0].name, "probe");
    await assert.rejects(run({action:"reconnect", server:""}), /未知/);
});

test("服务忙时拒绝全量恢复，活动请求正常返回后才可回收连接", async t => {
    const manager = createMcpHubManager();
    t.after(() => manager.closeAll());
    const config = { enabled:true, servers:{
        sample:{ command:process.execPath, args:[fileURLToPath(new URL("./fixtures/stdio-peer.mjs", import.meta.url))] }
    }};
    const run = args => manager.run(config, "owner", args, String);
    const [active, reset] = await Promise.allSettled([run({action:"tools", server:"sample"}), run({action:"reconnect"})]);
    assert.equal(active.value?.tools[0].name, "probe");
    assert.match(reset.reason?.message ?? "", /正忙/);
    assert.equal((await run({action:"reconnect"})).closed, 1);
});
