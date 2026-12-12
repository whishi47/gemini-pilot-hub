import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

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
