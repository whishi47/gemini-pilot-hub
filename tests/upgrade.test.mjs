import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { checkToolPolicy, isProtectedPath, maskNestedSecrets, maskSecretValues, mergeMonotonicPolicy, startAuditTrail } from "../core/security.mjs";
import { isToolEnabledForGroups } from "../core/tools/tool-groups.mjs";
import { applyTextPatch, setupPatchBackupTarget, createCheckpointStore } from "../core/runtime/fs-ops.mjs";
import { ConfigManager } from "../core/server/config-store.mjs";
import { writeUtf8File } from "../core/runtime/fs-ops.mjs";
import { readManyFiles, patchManyFiles, searchManyQueries } from "../core/runtime/batch-ops.mjs";
import { locatePaths, scanTextMatches } from "../core/runtime/search-ops.mjs";
import { extractFileLineSlice, sliceTailLines } from "../core/server/text-reader.mjs";
import { TaskRegistry } from "../core/server/task-registry.mjs";

function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-upgrade-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

test("安全策略只收紧，空交集和未知分组禁止调用", () => {
    const merged = mergeMonotonicPolicy({ securityProfile: "standard", enabledToolGroups: ["core"] },
        { securityProfile: "power", enabledToolGroups: ["exec"] });
    assert.equal(merged.securityProfile, "standard");
    assert.equal(mergeMonotonicPolicy({securityProfile:null}).securityProfile, "readonly");
    assert.equal(isToolEnabledForGroups("read_file", mergeMonotonicPolicy({}, {enabledToolGroups:"core"}).enabledToolGroups),false);
    assert.equal(isToolEnabledForGroups("read_file", merged.enabledToolGroups), false);
    assert.equal(isToolEnabledForGroups("read_file", ["typo"]), false);
    for (const tool of ["terminal_session", "mcp_hub", "run_shell", "dispatch_agent"]) {
        for (const policy of [{ securityProfile: "standard" }, { securityProfile: "invalid" }, { disableShell: true }]) {
            assert.equal(checkToolPolicy(tool, { action: "run" }, policy).allowed, false, tool);
        }
    }
    assert.equal(checkToolPolicy("save_image_asset", {}, { pauseWrites: true }).status, 423);
    assert.equal(checkToolPolicy("save_image_asset", {}, { securityProfile: "standard" }).allowed, true);
    assert.equal(checkToolPolicy("batch_edit", { verify: {} }, { securityProfile: "standard" }).allowed, false);
});

test("敏感文件旁车、嵌套对象与 YAML 脱敏", t => {
    const dataDir = fixture(t);
    assert.ok(isProtectedPath(path.join(dataDir, "config.json.orig"), { dataDir }).blocked);
    const sample = "ExampleValue123.abc";
    const nested = { password: sample };
    assert.ok(!JSON.stringify(maskNestedSecrets({ items: [nested] })).includes(sample));
    assert.ok(!maskSecretValues("  token: " + sample).text.includes(sample));
});

test("浏览器凭据库及其事务文件在各平台路径下受到保护", t => {
    const userHome = fixture(t);
    for (const relative of [
        "AppData/Local/Google/Chrome/User Data/Default/Login Data For Account-wal",
        "AppData/Local/Microsoft/Edge/User Data/Default/Network/Cookies-shm",
        "Library/Application Support/Google/Chrome/Profile 1/Login Data-journal",
        ".config/chromium/Default/Cookies-wal",
        ".mozilla/firefox/profile.default/cookies.sqlite-wal",
        "Library/Application Support/Firefox/Profiles/test/key4.db-shm"
    ]) {
        assert.ok(isProtectedPath(path.join(userHome, relative), {userHome}).blocked, relative);
    }
    assert.equal(isProtectedPath(path.join(userHome, "project", "cookies.sqlite"), {userHome}).blocked, false);
});

test("日志文件在打开时被截短，只解析实际读到的字节", t => {
    const dataDir = fixture(t);
    const audit = startAuditTrail({dataDir});
    const file = path.join(dataDir, "audit.jsonl");
    const row = JSON.stringify({ tool:"fresh", ok:true });
    fs.writeFileSync(file, row + "\n" + JSON.stringify({tool:"old"}));
    // 仅模拟操作系统短读，缓冲区尾部仍有内容，能稳定检验解析范围。
    const read = fs.readSync;
    t.mock.method(fs, "readSync", (fd, buffer, offset, length, position) => {
        const bytes = read(fd, buffer, offset, length, position);
        return position === 0 ? Math.min(bytes, row.length) : bytes;
    });
    assert.deepEqual(audit.readRecent().map(item => item.tool), ["fresh"]);
    assert.deepEqual(sliceTailLines(file, 2), [row]);
});

test("禁用 Shell 后同样拦截桌面录制、轨迹回放和组合步骤", () => {
    for (const action of ["start_recording", "replay_trajectory"]) {
        assert.equal(checkToolPolicy("desktop_window_control", {action}, {disableShell:true}).allowed, false);
    }
    assert.equal(checkToolPolicy("desktop_run_steps", {}, {disableShell:true}).allowed, false);
    assert.equal(checkToolPolicy("desktop_window_control", {action:"get_screen_size"}, {disableShell:true}).allowed, true);
});

test("拒改非法编码与过期摘要，批量检查点先全量验证再恢复", t => {
    const root = fixture(t);
    setupPatchBackupTarget(path.join(root, "vault"));
    const store = createCheckpointStore({ directory: path.join(root, "points") });
    const filePath = path.join(root, "a.txt");
    const edit = { filePath, target: "abc", replacement: "new" };
    for (const bytes of [[255, 254, 65, 0], [0, 1], [193, 192]]) {
        fs.writeFileSync(filePath, Buffer.from(bytes));
        assert.throws(() => writeUtf8File({filePath,content:"text"}));
        assert.deepEqual(fs.readFileSync(filePath),Buffer.from(bytes));
        assert.throws(() => applyTextPatch(edit));
        assert.throws(() => patchManyFiles([edit], String));
    }
    fs.writeFileSync(filePath, "abc");
    assert.throws(() => applyTextPatch({ ...edit, expectedSha256: "0".repeat(64) }), /SHA/);
    const b = path.join(root, "b.txt");
    fs.writeFileSync(b, "abc");
    const result = patchManyFiles([edit, { ...edit, filePath: b }], String, { checkpointStore: store });
    const checkpointId = result.checkpoint.checkpointId;
    const restore = () => store.restoreCheckpoint({ checkpointId, resolveAllowedPath: String });
    const meta = path.join(root, "points", checkpointId + ".json");
    const original = fs.readFileSync(meta);
    result.checkpoint.files[1].sha256Before = "0".repeat(64);
    fs.writeFileSync(meta, JSON.stringify(result.checkpoint));
    assert.throws(restore);
    assert.equal(fs.readFileSync(filePath, "utf8"), "new");
    fs.writeFileSync(meta, original);
    fs.writeFileSync(b, "another writer");
    assert.throws(() => store.restoreCheckpoint({checkpointId, resolveAllowedPath:String, automatic:true}), /回滚冲突/);
    assert.equal(fs.readFileSync(filePath, "utf8"), "new");
    assert.equal(fs.readFileSync(b,"utf8"),"another writer");
    assert.equal(restore().restored.length, 2);
    assert.equal(fs.readFileSync(b, "utf8"), "abc");
    // 在 POSIX 文件系统上验证脚本权限与只读位。
    if (process.platform !== "win32") {
        for (const mode of [0o444, 0o755]) {
            fs.chmodSync(filePath, mode);
            applyTextPatch({ ...edit, verify: true });
            assert.equal(fs.statSync(filePath).mode & 0o777, mode);
            fs.chmodSync(filePath, 0o644);
            fs.writeFileSync(filePath, "abc");
        }
    }
});

test("搜索恰好 N 项不截断，N+1 项才截断，拒绝反向行号", t => {
    const rootDir = fixture(t);
    const file = path.join(rootDir, "a.txt");
    fs.writeFileSync(file, "hit\nhit");
    fs.writeFileSync(path.join(rootDir, "b.js"), "x");
    assert.equal(locatePaths({ rootDir, pattern: "*.txt", maxResults: 1 }).truncated, false);
    const result = scanTextMatches({ rootDir, query: "hit", maxResults: 1 });
    assert.equal(result.truncated, true);
    assert.equal(result.matches.length, 1);
    assert.throws(() => extractFileLineSlice(file, 3, 1));
});

test("热重载移除旧客户端和自定义选项，落盘失败保持原策略", t => {
    const root = fixture(t);
    const configPath = path.join(root, "config.json");
    const manager = new ConfigManager({configPath, userHome:root, localAppData:root, pollIntervalMs:0});
    const reference = manager.data;
    manager.patchAndSave({clientPaths:{alpha:{}}, temporary:true});
    fs.writeFileSync(configPath,JSON.stringify({securityProfile:"readonly"}));
    manager.lastMtime = -1;
    manager.syncIfModified();
    assert.equal(manager.data,reference);
    assert.deepEqual(reference.clientPaths,{});
    assert.equal(reference.temporary,undefined);
    fs.unlinkSync(configPath);
    fs.mkdirSync(configPath);
    assert.throws(() => manager.patchAndSave({securityProfile:"power"}));
    assert.equal(reference.securityProfile,"readonly");
    assert.deepEqual(fs.readdirSync(root),["config.json"]);
});

test("写入摘要冲突和批量读取小预算均保持边界", t => {
    const filePath = path.join(fixture(t), "a.txt");
    fs.writeFileSync(filePath,"abc".repeat(1000));
    assert.throws(() => writeUtf8File({filePath,content:"new",expectedSha256:"0".repeat(64)}), /SHA/);
    const read = readManyFiles([{filePath},{filePath}],String,{maxTotalChars:50});
    assert.equal(read.results[0].ok,true);
    assert.ok(read.totalReturnedChars <= 50);
});

test("混合搜索的错误项和长路径也计入总返回预算", async t => {
    const rootDir = fixture(t);
    fs.writeFileSync(path.join(rootDir,"demo.txt"),"keyword" + "x".repeat(250));
    const queries = Array.from({length:10}, (_,i) => ({
        kind:"grep",query:"keyword",rootDir:i % 2 ? rootDir : path.join(rootDir,"missing".repeat(40))
    }));
    const result = await searchManyQueries(queries,String,{maxTotalChars:1000});
    assert.ok(result.usedChars <= result.maxTotalChars);
    assert.equal(result.usedChars,result.results.reduce((n,entry)=>n + JSON.stringify(entry).length,0));
    assert.equal(result.results.filter(item=>item.ok).length,5);
});

test("异步任务分片解码及大日志关闭后可立即读取", async t => {
    const root = fixture(t);
    const tasks = new TaskRegistry({ tasksDir: root, spillDir: root, getMaxOutputChars: () => 5000 });
    const result = await tasks.runSyncWithBudget({
        exe: process.execPath, args: ["-e", "process.stdout.write(Buffer.from([228]));setTimeout(()=>process.stdout.write(Buffer.concat([Buffer.from([184,173]),Buffer.alloc(80000,65)])),50)"],
        cwd: root, timeoutMs: 5000, maxOutputChars: 4000
    });
    assert.equal(result.stdout[0], "中");
    assert.equal(fs.statSync(result.spillPath).size, 80003);
});
