import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("两个 stdio 实例共享写入回执，并发提交后重试不重复追加", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-concurrent-"));
    const filePath = path.join(root, "parallel.txt");
    fs.writeFileSync(path.join(root,"config.json"), JSON.stringify({
        disableUpdateCheck:true, allowedRoots:[root], defaultWorkspaceDir:root, defaultCwd:root, loadGuard:{enabled:false}
    }));
    const clients = [1,2].map(id => new Client({name:"pilot-stdio-" + id, version:"1"}));
    t.after(async () => {
        await Promise.all(clients.map(client => client.close()));
        fs.rmSync(root, {recursive:true,force:true});
    });
    await Promise.all(clients.map(client => client.connect(new StdioClientTransport({
        command:process.execPath, args:[fileURLToPath(new URL("../core/mcp-server.mjs", import.meta.url)),"--stdio"],
        env:{GEMINI_PILOT_DATA_DIR:root}, stderr:"ignore"
    }), {timeout:30000})));
    const append = (client, content) => client.callTool({name:"write_file",
        arguments:{filePath,content,append:true,idempotencyKey:content}});
    for (const pair of [["once","once"], ["left","right"]]) {
        const results = await Promise.all(clients.map((client,i) => append(client, pair[i])));
        assert.ok(results.some(result => !result.isError));
        // 锁冲突允许重试，已成功的请求即使发生在另一个进程也只能执行一次。
        for (const [i,result] of results.entries()) {
            if (result.isError) { assert.match(result.content[0].text,/写入冲突/); }
            assert.ok(!(await append(clients[i],pair[i])).isError);
        }
    }
    assert.match(fs.readFileSync(filePath,"utf8"), /^once(?:leftright|rightleft)$/);
    assert.deepEqual(fs.readdirSync(path.join(root,"edit_backups",".write-locks")), []);
    // 独立的 stdio 实例不参与 HTTP 授权，也不能竞争创建 PIN 状态文件。
    assert.deepEqual(fs.readdirSync(root).filter(name => name.startsWith("oauth-state.json")), []);
});

test("显式查看 OAuth PIN 时不受默认 stdio 传输方式影响", t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-pin-cli-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({ disableUpdateCheck: true }));
    const entry = fileURLToPath(new URL("../core/mcp-server.mjs", import.meta.url));
    const result = spawnSync(process.execPath, [entry, "--oauth-pin"], {
        env: { ...process.env, GEMINI_PILOT_DATA_DIR: root, MCP_TRANSPORT: "stdio" },
        encoding: "utf8", windowsHide: true, timeout: 15000
    });
    assert.equal(result.status, 0);
    const { pin } = JSON.parse(fs.readFileSync(path.join(root, "oauth-state.json"), "utf8"));
    // 校验 CLI 与文件使用同一条记录，避免断言失败时打印实际 PIN。
    assert.ok(pin.plain && result.stdout.includes(pin.plain));
});

test("真实 stdio 入口验证默认与可选清单、回滚和重启后追加去重", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-stdio-"));
    const skillDirs = ["one","two"].map(name => path.join(root,name));
    for (const dir of skillDirs) {
        fs.mkdirSync(path.join(dir,"pilot-duplicate"),{recursive:true});
        fs.writeFileSync(path.join(dir,"pilot-duplicate","SKILL.md"),"same-name-" + path.basename(dir));
    }
    const config = { skillDirs, disableUpdateCheck:true, allowedRoots:[root], defaultWorkspaceDir:root, defaultCwd:root, loadGuard:{enabled:false} };
    const filePath = path.join(root,"note.txt");
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json",import.meta.url)));
    t.after(() => fs.rmSync(root,{recursive:true,force:true}));
    for (const enabled of [false,true]) {
        fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({...config, mcpHub:{enabled}}));
        const client = new Client({name:"pilot-stdio-test", version:"1"});
        const transport = new StdioClientTransport({command:process.execPath,
            args:[path.resolve(path.dirname(fileURLToPath(import.meta.url)),"../core/mcp-server.mjs"),"--stdio"],
            env:{GEMINI_PILOT_DATA_DIR:root}, stderr:"ignore"});
        try {
            await client.connect(transport,{timeout:30000});
            const list = (await client.listTools()).tools;
            assert.equal(list.length,pkg.mcpToolCount + Number(enabled));
            assert.equal(list.some(tool => tool.name === "mcp_hub"),enabled);
            assert.equal(client.getServerVersion().version,pkg.version);
            const call = (name, args) => client.callTool({name, arguments:args});
            const action = {action:"read_skill",agent:"pilot-duplicate"};
            const ambiguous = await call("dispatch_agent",action);
            assert.ok(ambiguous.isError);
            assert.match(ambiguous.content[0].text,/source/);
            const selected = await call("dispatch_agent",{...action,source:skillDirs[1]});
            assert.match(selected.content[0].text,/same-name-two/);
            const receipt = await call("write_file", {filePath,content:"hello",append:true,idempotencyKey:"test"});
            assert.ok(!receipt.isError);
            assert.equal(fs.readFileSync(filePath,"utf8"),"hello");
            // 校验进程失败应恢复原内容并返回结构化失败。
            const failed = await call("batch_edit", {edits:[{filePath,target:"hello",replacement:"changed"}],
                verify:{command:"exit 1",cwd:root}});
            assert.ok(failed.isError);
            assert.ok(JSON.parse(failed.content[0].text).rollback.ok);
            assert.equal(fs.readFileSync(filePath,"utf8"),"hello");
            const handoff = await call("browser_ask_user", {reason:"等待确认"});
            assert.equal(JSON.parse(handoff.content[0].text).notified,false);
        } finally { await client.close(); }
    }
});
