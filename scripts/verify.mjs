import { fileURLToPath } from "node:url";
import { TOOL_GROUPS, listToolNames } from "../core/tools/tool-groups.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8").replace(/^\uFEFF/, ""));
const PORT = 28990;  // 临时验证实例不使用用户服务端口。
const SECRET = `/mcp-verify-${crypto.randomBytes(12).toString("hex")}`;
const BASE = `http://127.0.0.1:${PORT}`;
const MCP_URL = `${BASE}${SECRET}`;
const LEGACY_ADMIN_KEY = "admin" + "Port";
const LEGACY_BUILD_TOOL = "cocos" + "_build";
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-pilot-verify-"));

const cfg = {
  host: "127.0.0.1",
  port: PORT,
  secretPath: SECRET,
  quotaPanelEnabled: true,
  bearerToken: "local-verify-token",
  requireBearerHeader: false,
  authMode: "legacy",
  secretShield: true,
  sensitivePathGuard: true,
  readOnlyMode: false,
  disableShell: false,
  allowAllPaths: false,
  allowedRoots: [DATA_DIR],
  defaultWorkspaceDir: DATA_DIR,
  defaultCwd: DATA_DIR,
  tunnelMode: "",
  publicDomain: "",
  maxOutputChars: 24000,
  loadGuard: {
    enabled: true,
    windowMs: 300000,
    soft: { calls: 3, responseChars: 200000, writeBytes: 200000, inputChars: 200000, latencyMs: 60000 },
    hard: { calls: 8, responseChars: 400000, writeBytes: 400000, inputChars: 400000, durationMs: 600000 },
    batchMaxTotalChars: 12000
  }
};
fs.writeFileSync(path.join(DATA_DIR, "config.json"), JSON.stringify(cfg, null, 2), "utf8");
fs.writeFileSync(path.join(DATA_DIR, "hud-accounts.json"), '{"accounts":[]}', "utf8");
fs.mkdirSync(path.join(DATA_DIR, "usage-profiles"), { recursive: true });
fs.writeFileSync(path.join(DATA_DIR, "usage-profiles", "profile.json"), "{}", "utf8");

const child = spawn(process.execPath, [path.join(ROOT, "core", "mcp-server.mjs")], {
  cwd: ROOT,
  env: { ...process.env, GEMINI_PILOT_DATA_DIR: DATA_DIR },
  stdio: ["ignore", "pipe", "pipe"]
});
let bootLog = "";
child.stdout.on("data", (b) => { bootLog += b.toString("utf8"); });
child.stderr.on("data", (b) => { bootLog += b.toString("utf8"); });

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

/** 校对实际注册结果与中英两份工具表，区分默认工具和显式开启的聚合器。 */
function verifyManifest(tools) {
  const read = file => fs.readFileSync(path.join(ROOT, file), "utf8");
  const names = listToolNames();
  const count = PACKAGE.mcpToolCount;
  const grouped = Object.values(TOOL_GROUPS).reduce((total, group) => total + group.size, 0);
  assert(names.length === grouped && grouped === count + 1, "duplicate or missing tool group entry");
  const defaults = names.filter(name => name !== "mcp_hub").sort();
  assert(defaults.join() === tools.map(t => t.name).sort().join(), "tool groups differ from MCP");
  for (const file of ["README.md", "README_EN.md"]) {
    const doc = read(file);
    assert(doc.includes(`version-v${PACKAGE.version}-`) && doc.includes(`Tools-${count}%20Built`), file + " badges mismatch");
    const rows = Array.from(doc.matchAll(/^\|[^|]*\| `([a-z_]+)` \|/gm), m => m[1]).sort();
    assert(rows.join() === defaults.join(), file + " tool table mismatch");
    for (const [group, members] of Object.entries(TOOL_GROUPS)) {
      assert(doc.includes("| `" + group + "` | " + members.size + " |"), file + " group mismatch " + group);
    }
  }
  assert(read("CHANGELOG.md").includes(`## [${PACKAGE.version}]`), "changelog mismatch");
  // 发布包只附带文档，仓库还须检查锁文件和静态官网。
  if (fs.existsSync(path.join(ROOT, "package-lock.json"))) {
    const lock = JSON.parse(read("package-lock.json"));
    assert(lock.version === PACKAGE.version && lock.packages[""].version === PACKAGE.version, "lock mismatch");
  }
  if (fs.existsSync(path.join(ROOT,"docs/index.html"))) {
    const site = read("docs/index.html");
    assert(site.includes("v" + PACKAGE.version) && site.includes(`<strong>${count}</strong>`), "site mismatch");
    const script = read("docs/script.js");
    assert(script.includes(count + " 个本地工具") && script.includes(count + " local tools"), "site language mismatch");
    for (const [, asset] of site.matchAll(/(?:src|href)="((?:\.\/)?(?:media\/[^"]+|logo.svg|styles.css|script.js))"/g)) {
      assert(fs.existsSync(path.join(ROOT, "docs", asset)), "site resource missing " + asset);
    }
  }
  console.log(`[verify] v${PACKAGE.version} · ${count} default tools + mcp_hub · ${Object.keys(TOOL_GROUPS).length} groups PASS`);
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function waitHealth() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return res;
    } catch {}
    if (child.exitCode !== null) throw new Error(`server exited early (${child.exitCode}): ${bootLog.slice(-800)}`);
    await sleep(250);
  }
  throw new Error(`health timeout: ${bootLog.slice(-800)}`);
}

async function mcpPost(method, params, id) {
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept": "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
  if (text.trim().startsWith("{")) return JSON.parse(text);
  const lines = text.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean);
  return JSON.parse(lines[lines.length - 1]);
}

async function callTool(name, args, id) {
  const res = await mcpPost("tools/call", { name, arguments: args }, id);
  return { result: res.result || null, error: res.error || null };
}

function parseJsonLoose(text) {
  const start = String(text || "").indexOf("{");
  if (start < 0) return {};
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return JSON.parse(text.slice(start, i + 1));
    }
  }
  return JSON.parse(String(text).trim());
}

try {
  const healthRes = await waitHealth();
  const health = await healthRes.json();
  assert(healthRes.status === 200, `health HTTP ${healthRes.status}`);
  assert(health.version === String(PACKAGE.version), `version mismatch: ${health.version} (expected ${PACKAGE.version})`);
  assert(!Object.prototype.hasOwnProperty.call(health, LEGACY_ADMIN_KEY), "health still exposes the legacy admin key");
  console.log(`[verify] 1. /health HTTP 200, version=${health.version}, legacy admin key absent PASS`);

  const panelBefore = await fetch(`${MCP_URL}/quota`, { headers: { "X-Request-Id": "verify-panel-before" } });
  const panelBeforeText = await panelBefore.text();
  assert(panelBefore.status === 200, `quota panel HTTP ${panelBefore.status}: ${panelBeforeText.slice(0, 200)}`);
  assert(panelBeforeText.includes("额度与调用复盘"), "quota panel title missing");
  assert(panelBefore.headers.get("x-request-id"), "quota panel request id missing");
  console.log("[verify] 1b. cross-platform quota panel authenticated HTML PASS");

  const listener = await new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port: PORT + 1 });
    socket.setTimeout(800);
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => resolve(false));
    socket.once("timeout", () => { socket.destroy(); resolve(false); });
  });
  assert(!listener, `unexpected listener on ${PORT + 1}`);
  console.log(`[verify] 2. port ${PORT + 1} not listening PASS`);

  const list = await mcpPost("tools/list", {}, 100);
  const tools = list.result?.tools || [];
  const expectedToolCount = Number(PACKAGE.mcpToolCount);
  assert(tools.length === expectedToolCount, `expected ${expectedToolCount} tools, got ${tools.length}`);
  verifyManifest(tools);
  assert(!tools.some((t) => t.name === LEGACY_BUILD_TOOL), "legacy build tool still registered");
  assert(tools.every((t) => t.annotations && typeof t.annotations === "object"), "some tools lack annotations");
  console.log(`[verify] 3. tools/list = ${tools.length} tools, all annotated, no legacy build tool PASS`);

  const sensitiveTargets = [
    path.join(DATA_DIR, "config.json"),
    path.join(DATA_DIR, "hud-accounts.json"),
    path.join(DATA_DIR, "current-quota-panel-url.txt"),
    path.join(DATA_DIR, "usage-profiles", "profile.json")
  ];
  for (const target of sensitiveTargets) {
    const r = await callTool("read_file", { filePath: target }, 200);
    const text = JSON.stringify(r);
    assert(r.error || r.result?.isError || /blocked/i.test(text), `sensitive path not blocked: ${target}`);
  }
  console.log(`[verify] 4. sensitive path blacklist blocked ${sensitiveTargets.length} targets PASS`);

  const image = await callTool("save_image_asset", {
    source: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    destPath: path.join(DATA_DIR, "generated-assets"),
    fileName: "verify-logo"
  }, 300);
  const imageText = image.result?.content?.[0]?.text || "";
  assert(!image.error && !image.result?.isError && /sha256/.test(imageText), `image tool failed: ${JSON.stringify(image).slice(0, 500)}`);
  const failedImage = await callTool("save_image_asset", {
    source: "verify-source-does-not-exist.png",
    destPath: path.join(DATA_DIR, "generated-assets"),
    fileName: "failed"
  }, 301);
  const failedImageText = failedImage.result?.content?.[0]?.text || "";
  assert(failedImage.result?.isError && /stage=source_read/.test(failedImageText) && /code=IMAGE_ASSET_SAVE_FAILED/.test(failedImageText), `image failure receipt missing: ${failedImageText}`);
  const panelAfter = await fetch(`${MCP_URL}/quota`);
  const panelAfterText = await panelAfter.text();
  assert(panelAfter.status === 200 && panelAfterText.includes("save_image_asset"), "quota panel did not expose image call audit");
  console.log("[verify] 4b. image save receipt and quota-panel audit visibility PASS");

  await runGuardChecks();
} catch (err) {
  console.error("VERIFY_FAIL:", err?.message || err);
  process.exitCode = 1;
} finally {
  try { child.kill("SIGTERM"); } catch {}
  await Promise.race([
    new Promise((r) => child.once("exit", r)),
    sleep(2000)
  ]);
  if (child.exitCode === null) { try { child.kill("SIGKILL"); } catch {} }
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch {}
  process.exit(process.exitCode || 0);
}

async function runGuardChecks() {
  const status = await callTool("load_guard_status", {}, 400);
  let calls = parseJsonLoose(status.result?.content?.[0]?.text || "{}").calls || 0;
  for (let i = 0; i < 16 && calls < 8; i++) {
    await callTool("list_dir", { dirPath: DATA_DIR, maxEntries: 5 }, 401 + i);
    const s = await callTool("load_guard_status", {}, 450 + i);
    calls = parseJsonLoose(s.result?.content?.[0]?.text || "{}").calls || 0;
  }
  assert(calls >= 8, `guard did not reach hard threshold: calls=${calls}`);
  const blocked = await callTool("list_dir", { dirPath: DATA_DIR }, 480);
  const blockedText = JSON.stringify(blocked);
  assert(/COMPACT_REQUIRED|load_guard_recover|gate|hard/i.test(blockedText), `hard gate not observed: ${blockedText.slice(0, 400)}`);
  const recover = await callTool("load_guard_recover", { action: "checkpoint_and_reset", reason: "isolated verify" }, 481);
  const recoverJson = parseJsonLoose(recover.result?.content?.[0]?.text || "{}");
  assert(recoverJson.ok === true && recoverJson.reset === true, `recover failed: ${JSON.stringify(recover)}`);
  const after = await callTool("load_guard_status", {}, 482);
  const afterJson = parseJsonLoose(after.result?.content?.[0]?.text || "{}");
  assert(afterJson.calls === 0 && afterJson.level === "normal", `guard not restored: ${JSON.stringify(afterJson)}`);
  console.log(`[verify] 5. rate-guard hard gate + load_guard_recover restored (calls 0, normal) PASS`);
}
