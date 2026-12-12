import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { applyTextPatch, performFilesystemTask, setupPatchBackupTarget } from "../core/runtime/fs-ops.mjs";
import { saveGeneratedImage } from "../core/runtime/image-saver.mjs";
import { readManyFiles, searchManyQueries } from "../core/runtime/batch-ops.mjs";
import { locatePaths, locateRipgrepBinary, ripgrepScan, scanTextMatches } from "../core/runtime/search-ops.mjs";
import { checkToolPolicy, maskSecretValues, isProtectedPath } from "../core/security.mjs";
import { startOAuthGate } from "../core/oauth2.mjs";
import { isWriteTool, measureWriteBytes, startPressureGuard } from "../core/rate-guard.mjs";

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pilot-test-${label}-`));
}

test("fs-ops: 保留 BOM 与 CRLF 的精确编辑、备份与恢复", () => {
  const dir = tempDir("edit");
  const backups = path.join(dir, "backups");
  setupPatchBackupTarget(backups);
  const file = path.join(dir, "sample.txt");
  const original = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from("alpha\r\nbeta\r\ngamma\r\n", "utf8")
  ]);
  fs.writeFileSync(file, original);

  const result = applyTextPatch({ filePath: file, target: "beta", replacement: "BETA" });
  assert.equal(result.ok, true);
  assert.equal(result.preservedBom, true);
  assert.equal(result.preservedEol, "CRLF");
  assert.ok(result.backupPath);
  const patched = fs.readFileSync(file);
  assert.deepEqual(patched.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));
  assert.match(patched.toString("utf8"), /alpha\r\nBETA\r\ngamma/);

  const restored = performFilesystemTask({
    action: "restore_backup",
    sourcePath: result.backupPath,
    destPath: file,
    resolveAllowedPath: (value) => path.resolve(value)
  });
  assert.equal(restored.ok, true);
  assert.deepEqual(fs.readFileSync(file), original);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("fs-ops: 兼容带旧元数据但没有 sha256 的历史备份", () => {
  const dir = tempDir("legacy-backup");
  const backups = path.join(dir, "backups");
  fs.mkdirSync(backups, { recursive: true });
  setupPatchBackupTarget(backups);
  const file = path.join(dir, "sample.txt");
  const backup = path.join(backups, "legacy.txt.bak");
  fs.writeFileSync(file, "new", "utf8");
  fs.writeFileSync(backup, "old", "utf8");
  fs.writeFileSync(backup + ".json", JSON.stringify({ originalPath: file, savedAt: new Date().toISOString(), bytes: 3 }), "utf8");

  const restored = performFilesystemTask({
    action: "restore_backup",
    sourcePath: backup,
    resolveAllowedPath: (value) => path.resolve(value)
  });
  assert.equal(restored.backupIntegrity, "legacy");
  assert.equal(fs.readFileSync(file, "utf8"), "old");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("image-saver: 校验真实格式、目录语义与远程私网拦截", async () => {
  const dir = tempDir("image-saver");
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const outputDir = path.join(dir, "generated-assets");
  const saved = await saveGeneratedImage({
    source: `data:image/png;base64,${png}`,
    destPath: outputDir,
    fileName: "logo",
    resolveAllowedPath: (value) => path.resolve(value)
  });
  assert.equal(saved.savedPath, path.join(outputDir, "logo.png"));
  assert.deepEqual(fs.readFileSync(saved.savedPath).subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  const textFile = path.join(dir, "plain.txt");
  fs.writeFileSync(textFile, "this is not an image", "utf8");
  await assert.rejects(
    () => saveGeneratedImage({ source: textFile, destPath: outputDir, fileName: "bad", resolveAllowedPath: (value) => path.resolve(value) }),
    /不是受支持的图片格式/
  );

  const remoteServer = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("private response");
  });
  await new Promise((resolve) => remoteServer.listen(0, "127.0.0.1", resolve));
  const port = remoteServer.address().port;
  await assert.rejects(
    () => saveGeneratedImage({ source: `http://127.0.0.1:${port}/image`, destPath: outputDir, resolveAllowedPath: (value) => path.resolve(value) }),
    /私有或回环地址/
  );
  await new Promise((resolve) => remoteServer.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("fs-ops: 忽略缩进的模糊匹配唯一命中", () => {
  const dir = tempDir("fuzzy");
  const file = path.join(dir, "demo.js");
  fs.writeFileSync(file, "function demo() {\n    const value = 1;\n    return value;\n}\n", "utf8");
  const result = applyTextPatch({
    filePath: file,
    target: "\tconst value = 1;",
    replacement: "  const value = 2;",
    fuzzyMatch: true
  });
  assert.equal(result.ok, true);
  assert.equal(result.matchMode, "fuzzy-whitespace");
  assert.match(fs.readFileSync(file, "utf8"), /    const value = 2;/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("search-ops 与 batch-ops: 查找、搜索与公平配额批量读取", () => {
  const dir = tempDir("search");
  fs.writeFileSync(path.join(dir, "a.txt"), "needle alpha\n".repeat(30), "utf8");
  fs.writeFileSync(path.join(dir, "b.txt"), "needle beta\n", "utf8");
  fs.mkdirSync(path.join(dir, "skip"));
  fs.writeFileSync(path.join(dir, "skip", "c.txt"), "needle gamma\n", "utf8");

  const found = locatePaths({ rootDir: dir, pattern: "*.txt", excludeDirs: ["skip"] });
  assert.deepEqual(found.files.sort(), ["a.txt", "b.txt"]);
  const searched = scanTextMatches({ rootDir: dir, query: "needle", maxResults: 5 });
  assert.ok(searched.matchCount > 0);
  assert.ok(searched.matches.every((line) => line.includes("needle")));

  const batch = readManyFiles(
    [
      { filePath: path.join(dir, "a.txt"), startLine: 1, endLine: 30 },
      { filePath: path.join(dir, "b.txt"), startLine: 1, endLine: 1 }
    ],
    (value) => path.resolve(value),
    { maxTotalChars: 400 }
  );
  assert.equal(batch.count, 2);
  assert.equal(batch.results.every((item) => item.ok), true);
  assert.equal(batch.results.some((item) => item.truncated), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("security: 密钥脱敏与敏感路径拦截", () => {
  const secret = `sk-${"A".repeat(30)}`;
  const masked = maskSecretValues(`token=${secret}`);
  assert.equal(masked.redactedCount, 1);
  assert.ok(!masked.text.includes(secret));

  const dir = tempDir("secure");
  fs.writeFileSync(path.join(dir, "config.json"), "{}", "utf8");
  fs.writeFileSync(path.join(dir, "hud-accounts.json"), "{}", "utf8");
  fs.mkdirSync(path.join(dir, "usage-profiles"));
  const options = { userHome: dir, dataDir: dir };
  for (const name of ["config.json", "hud-accounts.json", "current-quota-panel-url.txt", path.join("usage-profiles", "profile.json")]) {
    const verdict = isProtectedPath(path.join(dir, name), options);
    assert.equal(verdict.blocked, true, name);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test("security/rate-guard: 图片落盘工具遵守只读策略并计入写入量", () => {
  const blocked = checkToolPolicy("save_image_asset", {}, { readOnlyMode: true, disableShell: false });
  assert.equal(blocked.allowed, false);
  assert.equal(isWriteTool("save_image_asset", {}), true);
  assert.equal(measureWriteBytes("save_image_asset", { source: "data:image/png;base64,abc" }), Buffer.byteLength("data:image/png;base64,abc", "utf8"));
});

test("oauth2: PIN 格式、轮换与非法授权请求拦截", async () => {
  const dir = tempDir("oauth");
  const gate = startOAuthGate({ dataDir: dir, getConfig: () => ({ port: 28990 }) });
  const pin = gate.getPin();
  assert.match(pin, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  assert.notEqual(gate.rotatePin(), pin);

  const response = { headersSent: false, chunks: [], writeHead(status, headers) { this.status = status; this.headers = headers; }, end(body) { this.chunks.push(body); } };
  const req = { method: "GET", headers: { host: "127.0.0.1:28990" } };
  const url = new URL("http://127.0.0.1:28990/oauth/authorize?client_id=unknown&redirect_uri=http%3A%2F%2Flocalhost%2Fcb&response_type=code&code_challenge=abcdefghijklmnopqrstuvwxyz1234567890&code_challenge_method=S256");
  const handled = await gate.handleOAuthHttp(req, response, url);
  assert.equal(handled, true);
  assert.equal(response.status, 400);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("rate-guard: 滑动窗口硬拦截与检查点恢复", () => {
  const limits = {
    enabled: true,
    windowMs: 60_000,
    soft: { calls: 2, responseChars: 1e6, writeBytes: 1e6, inputChars: 1e6, latencyMs: 1e6 },
    hard: { calls: 4, responseChars: 1e6, writeBytes: 1e6, inputChars: 1e6, durationMs: 600_000 },
    batchMaxTotalChars: 12_000
  };
  const guard = startPressureGuard(() => limits);
  for (let index = 0; index < 4; index++) {
    const token = guard.begin("read_file", {});
    guard.finish(token, { content: [{ type: "text", text: "ok" }] });
  }
  assert.equal(guard.status().level, "hard");
  assert.equal(guard.begin("read_file", {}).blocked, true);
  assert.equal(guard.begin("load_guard_recover", {}).blocked, false);
  guard.reset("unit-test");
  assert.equal(guard.status().level, "normal");
  assert.equal(guard.status().calls, 0);
});

test("search-ops 与 batch-ops: locateRipgrepBinary 与 grep/batch_search 回归", async () => {
  const dir = tempDir("rg-regression");
  fs.writeFileSync(path.join(dir, "sample.txt"), "alpha\nTARGET_REGRESSION_42\nomega\n", "utf8");

  const rgPath = locateRipgrepBinary("");
  assert.ok(rgPath === null || typeof rgPath === "string");

  const grepRes = (rgPath ? ripgrepScan({ rgPath, rootDir: dir, query: "TARGET_REGRESSION_42" }) : null)
    || scanTextMatches({ rootDir: dir, query: "TARGET_REGRESSION_42" });
  assert.equal(grepRes.matchCount, 1);
  assert.ok(grepRes.matches[0].includes("sample.txt"));

  const batchRes = await searchManyQueries(
    [
      { kind: "grep", rootDir: dir, query: "TARGET_REGRESSION_42" },
      { kind: "find", rootDir: dir, pattern: "*.txt" }
    ],
    (value) => path.resolve(value),
    { maxTotalChars: 4000, rgPath }
  );
  assert.equal(batchRes.count, 2);
  assert.equal(batchRes.results[0].ok, true);
  assert.equal(batchRes.results[0].matchCount, 1);
  assert.equal(batchRes.results[1].ok, true);
  assert.deepEqual(batchRes.results[1].files, ["sample.txt"]);

  fs.rmSync(dir, { recursive: true, force: true });
});

test("oauth2: PIN 持久化同步、PKCE 换令牌、refresh_token 刷新与重放拦截", async () => {
  const dir = tempDir("oauth-refresh");
  const cfg = { port: 28990, oauthRotateRefreshTokens: true };
  const gate = startOAuthGate({ dataDir: dir, getConfig: () => cfg });

  // 确认跨进程/新实例读取到的持久化 PIN 一致
  const pinFromCli = startOAuthGate({ dataDir: dir, getConfig: () => cfg }).getPin();
  assert.equal(pinFromCli, gate.getPin());

  const host = "localhost:28990";
  const base = ["http", "://", host].join("");
  const redirectUri = `${base}/cb`;

  async function invoke(method, targetPath, { contentType = "", body = "" } = {}) {
    const chunks = body ? [Buffer.from(body, "utf8")] : [];
    const req = {
      method,
      headers: { host, ...(contentType ? { "content-type": contentType } : {}) },
      async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) yield chunk;
      }
    };
    const res = {
      headersSent: false,
      status: 0,
      headers: {},
      chunks: [],
      writeHead(status, headers = {}) {
        this.status = status;
        this.headers = headers;
        this.headersSent = true;
      },
      end(data = "") {
        if (data) this.chunks.push(Buffer.isBuffer(data) ? data.toString("utf8") : String(data));
      }
    };
    const handled = await gate.handleOAuthHttp(req, res, new URL(`${base}${targetPath}`));
    assert.equal(handled, true);
    return { status: res.status, headers: res.headers, text: res.chunks.join("") };
  }

  // 1. 动态注册客户端
  const regRes = await invoke("POST", "/oauth/register", {
    contentType: "application/json",
    body: JSON.stringify({
      client_name: "UnitTestClient",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none"
    })
  });
  assert.equal(regRes.status, 201);
  const { client_id: clientId } = JSON.parse(regRes.text);
  assert.ok(clientId);

  // 2. 获取授权页面并提取隐藏表单字段（含 _csrf）
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
  const state = "st_unit_refresh";
  const authQuery = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    state
  });
  const getAuth = await invoke("GET", `/oauth/authorize?${authQuery.toString()}`);
  assert.equal(getAuth.status, 200);

  const form = new URLSearchParams();
  for (const match of getAuth.text.matchAll(/<input[^>]+type=["']hidden["'][^>]*>/gi)) {
    const nameMatch = match[0].match(/name=["']([^"']+)["']/i);
    const valMatch = match[0].match(/value=["']([^"']*)["']/i);
    if (nameMatch) form.set(nameMatch[1], valMatch ? valMatch[1] : "");
  }
  form.set("pin", pinFromCli);
  form.set("decision", "approve");

  // 3. 提交正确 PIN 审批 -> 302 回调带 code，且 PIN 自动轮换落盘
  const postAuth = await invoke("POST", "/oauth/authorize", {
    contentType: "application/x-www-form-urlencoded",
    body: form.toString()
  });
  assert.equal(postAuth.status, 302);
  const callbackUrl = new URL(postAuth.headers.Location);
  const authCode = callbackUrl.searchParams.get("code");
  assert.ok(authCode);
  assert.equal(callbackUrl.searchParams.get("state"), state);
  const rotatedPin = startOAuthGate({ dataDir: dir, getConfig: () => cfg }).getPin();
  assert.notEqual(rotatedPin, pinFromCli);

  // 4. PKCE S256 换取初始 access_token + refresh_token
  const tokRes = await invoke("POST", "/oauth/token", {
    contentType: "application/x-www-form-urlencoded",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: authCode,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: codeVerifier
    }).toString()
  });
  assert.equal(tokRes.status, 200);
  const initialTokens = JSON.parse(tokRes.text);
  assert.ok(initialTokens.access_token);
  assert.ok(initialTokens.refresh_token);
  assert.equal(gate.verifyBearerToken(`Bearer ${initialTokens.access_token}`).ok, true);

  // 5. 错误 client_id 尝试刷新应被拒绝（400）
  const wrongClientRes = await invoke("POST", "/oauth/token", {
    contentType: "application/x-www-form-urlencoded",
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: initialTokens.refresh_token,
      client_id: "wrong-client-id"
    }).toString()
  });
  assert.equal(wrongClientRes.status, 400);

  // 6. 合法 refresh_token 刷新 -> 签发新 access_token 与轮换后的新 refresh_token
  const refreshRes = await invoke("POST", "/oauth/token", {
    contentType: "application/x-www-form-urlencoded",
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: initialTokens.refresh_token,
      client_id: clientId
    }).toString()
  });
  assert.equal(refreshRes.status, 200);
  const refreshed = JSON.parse(refreshRes.text);
  assert.ok(refreshed.access_token);
  assert.notEqual(refreshed.access_token, initialTokens.access_token);
  assert.ok(refreshed.refresh_token);
  assert.notEqual(refreshed.refresh_token, initialTokens.refresh_token);
  assert.equal(gate.verifyBearerToken(`Bearer ${refreshed.access_token}`).ok, true);

  // 7. 重放已轮换的旧 refresh_token 必须被拦截（400）
  const replayRes = await invoke("POST", "/oauth/token", {
    contentType: "application/x-www-form-urlencoded",
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: initialTokens.refresh_token,
      client_id: clientId
    }).toString()
  });
  assert.equal(replayRes.status, 400);

  // 撤销刷新令牌时，同一授权产生的访问令牌也应失效。
  const revoke = await invoke("POST", "/oauth/revoke", {
    contentType: "application/x-www-form-urlencoded",
    body: new URLSearchParams({ token: refreshed.refresh_token, client_id: clientId }).toString()
  });
  assert.equal(revoke.status, 200);
  assert.equal(gate.verifyBearerToken(`Bearer ${refreshed.access_token}`).ok, false);
  assert.equal(gate.verifyBearerToken(`Bearer ${initialTokens.access_token}`).ok, false);

  fs.rmSync(dir, { recursive: true, force: true });
});
