import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {randomUUID} from "node:crypto";
import {once} from "node:events";

test("同端口真实 HTTP 请求隔离身份、权限、跨域、共享记忆与 REST", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-http-"));
    process.env.GEMINI_PILOT_DATA_DIR = root;
    const secretPath = "/team/mcp-" + randomUUID();
    const alice = randomUUID();
    const bob = randomUUID();
    const alicePath = "/mcp-client-" + randomUUID();
    const bobPath = "/mcp-client-" + randomUUID();
    const cfg = {
        allowedRoots: [root], defaultCwd: root, secretPath, allowedOrigins: ["https://example.org"],
        loadGuard: { enabled: false },
        clientPaths: {
            [alicePath]: {clientId:"alice", bearerToken:alice, securityProfile:"readonly", enabledToolGroups:["core"]},
            [bobPath]: {clientId:"bob", bearerToken:bob, securityProfile:"standard", enabledToolGroups:["core","memory"]}
        }
    };
    fs.writeFileSync(path.join(root, "config.json"), JSON.stringify(cfg));
    const {appContext:ctx} = await import("../core/server/app-context.mjs");
    const {PilotHttpGateway} = await import("../core/server/http-entry.mjs");
    const gateway = new PilotHttpGateway(ctx);
    const server = gateway.server.listen(0, "127.0.0.1");
    await once(server,"listening");
    t.after(async () => {
        await gateway.cleanupBridges();
        server.close();
        fs.rmSync(root,{recursive:true,force:true});
    });
    const request = (route, token, body, origin) => fetch("http://127.0.0.1:" + server.address().port + route, {
        method: body ? "POST" : "GET",
        headers: {"Content-Type":"application/json", Accept:"application/json, text/event-stream",
            ...token ? {Authorization:"Bearer " + token} : {}, ...origin ? {Origin:origin} : {}},
        body: body && JSON.stringify(body)
    });
    const spec = alicePath + "/openapi.json";
    const read = {jsonrpc:"2.0",id:1,method:"tools/list",params:{}};
    assert.equal((await request(alicePath,bob,read)).status,403);
    assert.equal((await request(alicePath,alice,read)).status,200);
    assert.notEqual((await request(spec,alice)).status,200);
    assert.notEqual((await request(alicePath + "/quota",alice)).status,200);
    ctx.config.openapiEnabled = true;
    assert.equal((await request(spec,bob)).status,403);
    assert.equal((await request(spec,alice,null,"https://invalid.example")).status,403);
    const allowed = await request(spec,alice,null,"https://example.org");
    assert.equal(allowed.headers.get("access-control-allow-origin"),"https://example.org");
    const schema = await allowed.json();
    assert.equal(schema.openapi,"3.1.0");
    assert.ok(schema.paths["/rest/read_file"]);
    assert.ok(!schema.paths["/rest/run_shell"]);
    assert.ok(!JSON.stringify(schema).includes(alice));
    const filePath = path.join(root,"verify.txt");
    const write = {filePath,content:"ok"};
    assert.equal((await request(alicePath+"/rest/write_file",alice,write)).status,403);
    ctx.config.pauseWrites = true;
    assert.equal((await request(bobPath+"/rest/write_file",bob,write)).status,423);
    const pipe = {steps:[{tool:"write_file",arguments:write}]};
    assert.equal((await request(bobPath+"/rest/run_pipeline",bob,pipe)).status,423);
    assert.equal((await request(bobPath+"/rest/load_guard_recover",bob,{action:"reset"})).status,423);
    assert.ok(!fs.existsSync(filePath));
    ctx.config.pauseWrites = false;
    assert.equal((await request(alicePath+"/rest/run_pipeline",alice,pipe)).status,403);
    assert.equal((await request(bobPath+"/rest/load_guard_recover",bob,{})).status,403);
    assert.equal((await request(bobPath+"/rest/write_file",bob,write)).status,200);
    assert.equal(fs.readFileSync(filePath,"utf8"),"ok");
    assert.equal((await request(secretPath+"/rest/read_file",null,{filePath})).status,200);
    assert.equal((await request(bobPath+"/rest/run_shell",bob,{})).status,404);
    assert.equal((await request(bobPath+"/rest/run_pipeline",bob,{steps:[{tool:"run_shell"}]})).status,404);
    assert.equal((await request(bobPath+"/rest/local_memory",bob,{action:"append",entry:"private memo"})).status,200);
    assert.equal((await request(bobPath+"/rest/local_memory",bob,{scope:"handoff",action:"append",entry:"shared memo"})).status,200);
    const label = path.basename(root);
    ctx.config.memoryFilePath = path.join(root, "main", "MEMORY.md");
    fs.mkdirSync(path.dirname(ctx.config.memoryFilePath));
    fs.writeFileSync(ctx.config.memoryFilePath, label + " primary-note");
    const memo = await request(bobPath+"/rest/local_memory",bob,{action:"append",entry:label + " restricted-note"});
    assert.equal(memo.status,200);
    const snapshot = await request(bobPath+"/rest/project_bootstrap",bob,{projectDir:root});
    const details = await snapshot.text();
    assert.match(details,/restricted-note/);
    assert.doesNotMatch(details,/primary-note/);
    // 热收紧后不能再通过快照间接读取早先保留的客户端记忆。
    ctx.config.clientPaths[bobPath].enabledToolGroups = ["core"];
    const limited = await request(bobPath+"/rest/project_bootstrap",bob,{projectDir:root});
    assert.equal(limited.status,200);
    assert.doesNotMatch(await limited.text(),/restricted-note/);
    ctx.config.clientPaths[alicePath].enabledToolGroups = ["memory"];
    const mem = await request(alicePath+"/rest/local_memory",alice,{scope:"handoff"});
    const content = await mem.text();
    assert.match(content,/shared memo/);
    assert.doesNotMatch(content,/private memo/);
    ctx.config.authMode = "oauth2";
    assert.equal((await request("/mcp/quota")).status,401);
    assert.equal((await request("/quota-panel")).status,401);
    assert.equal((await request(secretPath+"/quota")).status,403);
});

test("桌面和浏览器资源在调用期间互斥，释放后其他身份可以继续使用", async () => {
    const {acquireResourceLock} = await import("../core/server/openapi-entry.mjs");
    const release = acquireResourceLock("browser_cua", "alice");
    assert.equal(acquireResourceLock("browser_devtools", "bob"), null);
    assert.equal(acquireResourceLock("desktop_click", "bob"), null);
    release();
    const another = acquireResourceLock("desktop_click", "bob");
    assert.ok(another);
    another();
});
