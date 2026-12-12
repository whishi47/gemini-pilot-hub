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
});
