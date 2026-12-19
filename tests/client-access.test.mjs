// SPDX-License-Identifier: AGPL-3.0-only
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { runDoctor } from "../core/doctor.mjs";

// 两个独立项目共用一个临时网关，第三个目录仅用于验证全局限制。
const root = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-access-"));
const projects = path.join(root, "projects");
const one = path.join(projects, "one");
const two = path.join(projects, "one-more");
const outside = path.join(root, "outside.txt");
const first = path.join(one, "file.txt");
const second = path.join(two, "file.txt");
for (const folder of [one, two]) { fs.mkdirSync(folder, { recursive: true }); }
fs.writeFileSync(first, "alpha-only");
fs.writeFileSync(second, "beta-only");
fs.writeFileSync(outside, "outside-global");
process.env.GEMINI_PILOT_DATA_DIR = root;
const route = "/client-" + randomUUID();
const peer = "/client-" + randomUUID();
const cfg = {
    secretPath: "/main-" + randomUUID(), allowedRoots: [projects], defaultCwd: projects,
    openapiEnabled: true, loadGuard: { enabled: false }, disableUpdateCheck: true,
    clientPaths: {
        [route]: { clientId: "alpha", bearerToken: randomUUID(), securityProfile: "standard",
            enabledToolGroups: ["core"], enabledTools: ["read_file", "run_pipeline", "git_inspect"], allowedRoots: [one] },
        [peer]: { clientId: "beta", bearerToken: randomUUID(), securityProfile: "standard", allowedRoots: [two] }
    }
};
const configFile = path.join(root, "config.json");
fs.writeFileSync(configFile, JSON.stringify(cfg));
const { appContext: ctx } = await import("../core/server/app-context.mjs");
const { PilotHttpGateway } = await import("../core/server/http-entry.mjs");
const gateway = new PilotHttpGateway(ctx);
const http = gateway.server.listen(0, "127.0.0.1");
await once(http, "listening");
const base = "http://127.0.0.1:" + http.address().port;
const headers = id => ({ Authorization: "Bearer " + cfg.clientPaths[id].bearerToken, "Content-Type": "application/json" });
const rest = (id, tool, args) => fetch(base + id + "/rest/" + tool, {
    method: "POST", headers: headers(id), body: JSON.stringify(args)
});
const client = new Client({ name: "pilot-access", version: "1" });
test.after(async () => {
    await client.close();
    await gateway.cleanupBridges();
    http.close();
    fs.rmSync(root, { recursive: true, force: true });
});
await client.connect(new StreamableHTTPClientTransport(new URL(base + route), { requestInit: { headers: headers(route) } }));
test.beforeEach(() => {
    Object.assign(ctx.config, structuredClone(cfg));
    delete ctx.config.enabledTools;
    delete ctx.config.allowAllPaths;
});

test("MCP 与 OpenAPI 同时收紧工具组和单项授权，流水线预检拒绝未授权写入", async () => {
    const names = async () => (await client.listTools()).tools.map(item => item.name).sort();
    assert.deepEqual(await names(), ["read_file", "run_pipeline"]);
    const spec = await fetch(base + route + "/openapi.json", { headers: headers(route) });
    assert.deepEqual(Object.keys((await spec.json()).paths).sort(), ["/rest/read_file", "/rest/run_pipeline"]);
    const args = { filePath: first, content: "denied" };
    const denied = await client.callTool({ name: "write_file", arguments: args });
    assert.equal(denied.structuredContent?.status, 404);
    assert.equal((await rest(route, "run_pipeline", { steps: [{ tool: "write_file", arguments: args }] })).status, 404);
    assert.equal(fs.readFileSync(first, "utf8"), "alpha-only");
    ctx.config.enabledTools = ["read_file", "write_file"];
    assert.deepEqual(await names(), ["read_file"]);
    for (const invalid of [[], null, "read_file", ["missing"], ["write_file_typo"]]) {
        ctx.config.clientPaths[route].enabledTools = invalid;
        assert.deepEqual(await names(), []);
    }
});

test("并发请求与流水线使用各自的目录，客户端不能放宽全局目录", async () => {
    const read = filePath => ({ filePath });
    const [alpha, beta, denied, nested] = await Promise.all([
        rest(route, "read_file", read(first)), rest(peer, "read_file", read(second)),
        rest(peer, "read_file", read(first)), rest(route, "run_pipeline", { steps: [{ tool: "read_file", arguments: read(second) }] })
    ]);
    assert.match(await alpha.text(), /alpha-only/);
    assert.match(await beta.text(), /beta-only/);
    assert.equal(denied.status, 400);
    assert.doesNotMatch(await denied.text(), /alpha-only/);
    assert.equal(nested.status, 400);
    assert.doesNotMatch(await nested.text(), /beta-only/);
    ctx.config.clientPaths[route].allowedRoots = [root];
    assert.equal((await rest(route, "read_file", read(outside))).status, 400);
    assert.equal((await rest(route, "read_file", read(second))).status, 200);
});

test("全局允许所有路径时仍检查客户端的链接目标、空目录与非法配置", async () => {
    ctx.config.allowAllPaths = true;
    const link = path.join(one, "link");
    fs.symlinkSync(two, link, process.platform === "win32" ? "junction" : "dir");
    const read = filePath => client.callTool({ name: "read_file", arguments: { filePath } });
    assert.equal((await read(path.join(link, "file.txt"))).isError, true);
    for (const invalid of [[], null, one, [""], ["relative"], [one, null]]) {
        ctx.config.clientPaths[route].allowedRoots = invalid;
        assert.equal((await read(first)).isError, true);
    }
    delete ctx.config.clientPaths[route].allowedRoots;
    assert.match((await read(outside)).content[0].text, /outside-global/);
});

test("诊断能发现无效的客户端权限配置，输出不含密钥与目录", async () => {
    assert.equal((await runDoctor()).ok, true);
    for (const patch of [{ enabledTools: ["typo"] }, { allowedRoots: ["relative"] }, { clientId: "beta" }]) {
        const bad = structuredClone(cfg);
        Object.assign(bad.clientPaths[route], patch);
        fs.writeFileSync(configFile, JSON.stringify(bad));
        const report = await runDoctor();
        assert.equal(report.ok, false);
        assert.equal(report.checks.clients, false);
        assert.ok(!JSON.stringify(report).includes(cfg.clientPaths[route].bearerToken));
        assert.ok(!JSON.stringify(report).includes(path.basename(root)));
    }
});
