// Gemini Pilot Hub - 全局单例上下文组装层
// SPDX-License-Identifier: AGPL-3.0-only
import { APP_VERSION } from "../version.mjs";
import { fileURLToPath } from "node:url";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { attachDesktopBridge, detachDesktopBridge, invokeDesktopBridge, readDesktopBridgeStatus } from "../bridge-cua.mjs";
import { attachBrowserBridge, detachBrowserBridge, invokeBrowserBridge, readBrowserBridgeStatus, reattachBrowserBridge } from "../bridge-devtools.mjs";
import { startDailyLogger } from "../logger.mjs";
import { startOAuthGate } from "../oauth2.mjs";
import { normalizePressureLimits, startPressureGuard } from "../rate-guard.mjs";
import { assembleProjectSnapshot, outlineManyFiles, patchManyFiles, readManyFiles, searchManyQueries } from "../runtime/batch-ops.mjs";
import { composePowerShellCommand, composeShellCommand, diagnoseProject, executeChecks, stageTempScript } from "../runtime/exec-ops.mjs";
import { applyTextPatch, createCheckpointStore, performFilesystemTask, setupPatchBackupTarget } from "../runtime/fs-ops.mjs";
import { saveGeneratedImage } from "../runtime/image-saver.mjs";
import { accessSharedMemory, analyzeImageWithModel, condenseLogText, discoverProxyEndpoint, trimLocalStorage } from "../runtime/memory-vision.mjs";
import { buildCodeSkeleton, locatePaths, locateRipgrepBinary, ripgrepScan, scanTextMatches } from "../runtime/search-ops.mjs";
import { checkToolPolicy, evaluateSecurityProfile, isLoopbackHttpUrl, maskSecretValues, mergeMonotonicPolicy, resolveGuardedPath, sanitizeToolResponse, startAuditTrail, startReceiptLedger } from "../security.mjs";
import { AgentDispatcher, detectGeminiCliAuth, interpolateTemplateArgs, resolveAgyEffortFlag } from "./agent-dispatch.mjs";
import { ConfigManager, REPO_SLUG, semverDiff } from "./config-store.mjs";
import { BinaryLocator, checkPidAlive, execBuffered, killProcessHierarchy, supportsWinSandboxMode, wrapBatchInvocation } from "./process-utils.mjs";
import { sliceIncrementalTail, TaskRegistry } from "./task-registry.mjs";
import { extractFileLineSlice, sliceTailLines } from "./text-reader.mjs";

const IS_WIN = process.platform === "win32";
const ROOT_DIR = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const IS_STDIO_MODE = process.argv.includes("--stdio") || process.env.MCP_TRANSPORT === "stdio";
const USER_HOME = process.env.USERPROFILE || process.env.HOME || "";
const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(USER_HOME, "AppData", "Local");
const IS_NPM_PKG = ROOT_DIR.split(path.sep).includes("node_modules");
const DATA_DIR = path.resolve(
  process.env.GEMINI_PILOT_DATA_DIR || (IS_NPM_PKG && USER_HOME ? path.join(USER_HOME, ".gemini-pilot-hub") : ROOT_DIR)
);

const CONFIG_PATH = path.join(DATA_DIR, "config.json");
const TASKS_DIR = path.join(DATA_DIR, "tasks");
const TMP_CAPTURES_DIR = path.join(DATA_DIR, "tmp_captures");
const TRASH_DIR = path.join(DATA_DIR, "trash");
const CHECKPOINT_DIR = path.join(DATA_DIR, "context_checkpoints");
const FILE_CHECKPOINT_DIR = path.join(DATA_DIR, "file_checkpoints");
const AUDIT_LOG = path.join(DATA_DIR, "recordAudit.log");
const BRAIN_DIR = path.join(USER_HOME, ".gemini", "antigravity", "brain");
const SPILL_DIR = path.join(TMP_CAPTURES_DIR, "spills");

for (const dir of [DATA_DIR, TASKS_DIR, TMP_CAPTURES_DIR, CHECKPOINT_DIR, FILE_CHECKPOINT_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}
setupPatchBackupTarget(path.join(DATA_DIR, "edit_backups"), currentFileOwner);

const configManager = new ConfigManager({
  configPath: CONFIG_PATH,
  userHome: USER_HOME,
  localAppData: LOCAL_APPDATA,
  isWin: IS_WIN,
  appVersion: APP_VERSION
});
const config = configManager.data;
const pilotLogger = startDailyLogger(DATA_DIR, {
  silentConsole: true,
  maskText: (value) => maskSecretValues(value, { enabled: config.secretShield !== false }).text
});
configManager.attachLogger(pilotLogger);

const auditLogger = startAuditTrail({
  dataDir: DATA_DIR,
  getSecretShieldEnabled: () => config.secretShield !== false
});
const mcpCallContext = new AsyncLocalStorage();
/** 使用服务端绑定的身份隔离回执、备份与检查点，未标记的旧数据仅留给本机默认入口。 */
function currentFileOwner() {
  const active = mcpCallContext.getStore();
  const principal = active?.clientId ? `client:${active.clientId}` : active?.principal;
  // 保留本地 stdio 历史备份的可恢复性，网络调用始终独立。
  if (!principal || principal === "stdio") { return ""; }
  return crypto.createHash("sha256").update(principal).digest("hex");
}
const fileReceipts = startReceiptLedger({ dataDir: DATA_DIR, currentOwner: currentFileOwner });
// 多个 stdio 实例可共用数据目录，只有 HTTP 服务和显式查 PIN 的命令需要初始化授权文件。
const needsOAuth = !IS_STDIO_MODE || process.argv.includes("--oauth-pin");
const oauth2 = needsOAuth ? startOAuthGate({
  dataDir: DATA_DIR,
  getConfig: () => config,
  onAudit: (tool, detail, meta) => auditLogger.log(tool, detail, meta)
}) : null;

attachDesktopBridge(config.cuaDriverPath);
attachBrowserBridge({
  scriptPath: config.chromeDevtoolsScript || "",
  browserUrl: config.chromeDevtoolsBrowserUrl ?? "auto",
  wsEndpoint: config.chromeDevtoolsWsEndpoint || "",
  autoConnect: Boolean(config.chromeDevtoolsAutoConnect),
  channel: config.chromeDevtoolsChannel || "",
  fallbackToLaunch: config.chromeDevtoolsFallbackToLaunch !== false,
  userDataDir: config.chromeDevtoolsUserDataDir || "",
  isolated: Boolean(config.chromeDevtoolsIsolated)
});

const DEFAULT_WORKSPACE = config.defaultWorkspaceDir || config.allowedRoots?.[0] || USER_HOME || process.cwd();
const DEFAULT_CWD = config.defaultCwd || DEFAULT_WORKSPACE;
const AGY_BIN = config.agyPath || (IS_WIN ? path.join(LOCAL_APPDATA, "agy", "bin", "agy.exe") : "agy");
const GEMINI_CLI_BIN = config.geminiCliPath || (IS_WIN ? "gemini.cmd" : "gemini");

const loadGuard = startPressureGuard(() => config.loadGuard);
const binaryLocator = new BinaryLocator(USER_HOME);

/** 独立路径沿用旧 clientId，OAuth 与共享 HTTP 入口使用带命名空间的服务端身份。 */
function currentTaskOwner() {
  const active = mcpCallContext.getStore();
  if (active?.clientId) { return active.clientId; }
  const principal = active?.principal;
  // 无归属历史记录仅保留给本机，网络入口不得以缺少 clientId 为由共享任务。
  if (principal?.startsWith("oauth:") || principal === "legacy:secretPath") { return principal; }
  return undefined;
}

const taskRegistry = new TaskRegistry({
  tasksDir: TASKS_DIR,
  currentOwner: currentTaskOwner,
  spillDir: SPILL_DIR,
  getMaxOutputChars: () => config.maxOutputChars || 32000
});
const fileCheckpointStore = createCheckpointStore({ directory: FILE_CHECKPOINT_DIR, currentOwner: currentFileOwner });

function recordAudit(tool, detail, meta = {}) {
  const active = mcpCallContext.getStore();
  if (active && active.toolName === tool) {
    active.detail = detail;
    return null;
  }
  const contextMeta = active
    ? { requestId: active.requestId, principal: active.principal }
    : {};
  return auditLogger.log(tool, detail, { ...contextMeta, ...meta });
}

/** 记忆工具和项目快照共用客户端边界，仅显式交接时访问共享区。 */
function memoryPaths(scope) {
  const clientId = mcpCallContext.getStore()?.clientId;
  let memoryPath = config.memoryFilePath || path.join(USER_HOME, ".gemini", "config", "plugins", "agy-memory", "memory", "MEMORY.md");
  if (scope === "handoff") {
    memoryPath = path.join(DATA_DIR, "handoff", "MEMORY.md");
  } else if (clientId) {
    // 私有路径只信任鉴权后绑定的客户端编号。
    memoryPath = path.join(DATA_DIR, "client-data", clientId, "MEMORY.md");
  }
  return { memoryPath, sidecarPath: path.join(path.dirname(memoryPath), "MEMORY.gemini.md") };
}

function resolveAllowedPath(targetPath) {
  configManager.syncIfModified();
  return resolveGuardedPath(targetPath, {
    allowAllPaths: Boolean(config.allowAllPaths),
    allowedRoots: Array.isArray(config.allowedRoots) ? config.allowedRoots : [],
    clientRoots: mcpCallContext.getStore()?.clientRoots,
    sensitivePathGuard: config.sensitivePathGuard !== false,
    userHome: USER_HOME,
    dataDir: DATA_DIR,
    blockedPaths: Array.isArray(config.blockedPaths) ? config.blockedPaths : [],
    allowedSensitivePaths: Array.isArray(config.allowedSensitivePaths) ? config.allowedSensitivePaths : []
  });
}

const agentDispatcher = new AgentDispatcher({
  userHome: USER_HOME,
  localAppData: LOCAL_APPDATA,
  defaultWorkspace: DEFAULT_WORKSPACE,
  defaultAgyBin: AGY_BIN,
  defaultGeminiBin: GEMINI_CLI_BIN,
  readConfig: () => configManager.readFreshOrCurrent(),
  resolveAllowedPath,
  locator: binaryLocator,
  taskRunner: taskRegistry
});

async function captureWindowShot({ pid, window_id }) {
  const shotFile = path.join(TMP_CAPTURES_DIR, `cap_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.png`);
  const bridgeResp = pid && window_id
    ? await invokeDesktopBridge("get_window_state", {
        pid,
        window_id,
        include_accessibility_tree: false,
        include_screenshot: true,
        max_image_dimension: 0,
        screenshot_out_file: shotFile
      })
    : await invokeDesktopBridge("get_desktop_state", {
        max_image_dimension: 0,
        screenshot_out_file: shotFile
      });

  if (bridgeResp.isError || !fs.existsSync(shotFile)) {
    const errMsg = bridgeResp.content?.map((item) => item.text).filter(Boolean).join(" ") || "Screenshot capture failed";
    throw new Error(errMsg);
  }
  return shotFile;
}

async function clickWithRetry({ pid, window_id, x, y, delivery_mode }) {
  const hasWindow = Boolean(pid && window_id);
  const payload = hasWindow
    ? { pid, window_id, x, y, scope: "window", delivery_mode: delivery_mode || "background" }
    : { x, y, scope: "desktop", delivery_mode: delivery_mode || "foreground" };

  let result = await invokeDesktopBridge("click", payload);
  const detail = result.content?.map((item) => item.text).filter(Boolean).join(" ") || "";
  if (result.isError && !delivery_mode && /background_unavailable/i.test(detail)) {
    result = await invokeDesktopBridge("click", { ...payload, delivery_mode: "foreground" });
  }
  return result;
}

function writeRecoveryPoint({ reason = "manual", summary = "", before, recent }) {
  const stamp = new Date();
  const compact = stamp.toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  const checkpointId = `checkpoint-${compact}-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
  const filePath = path.join(CHECKPOINT_DIR, `${checkpointId}.json`);
  const record = {
    checkpointId,
    createdAt: stamp.toISOString(),
    reason: String(reason || "manual").slice(0, 200),
    summary: String(summary || "").slice(0, 8000),
    localOnly: true,
    note: "本地负载恢复检查点，不影响云端对话历史。",
    loadGuard: before,
    recentCalls: Array.isArray(recent) ? recent.slice(-12) : []
  };

  const tempFile = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify(record, null, 2), "utf8");
  fs.renameSync(tempFile, filePath);

  try {
    const snapshots = fs.readdirSync(CHECKPOINT_DIR)
      .filter((name) => name.endsWith(".json"))
      .map((name) => {
        const full = path.join(CHECKPOINT_DIR, name);
        return { full, mtime: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
    for (const old of snapshots.slice(100)) fs.unlinkSync(old.full);
  } catch {}

  return { checkpointId, filePath, record };
}

function renderGateNotice(snapshot, level, { blocked = false, toolName = "" } = {}) {
  const heading = level === "hard" ? "MCP 负载门阀：COMPACT_REQUIRED（本地硬暂停）" : "MCP 负载门阀：WARN（本地预警）";
  const guidance = blocked
    ? "本次工具调用已被本地门阀拦截；请先执行 load_guard_recover(action=checkpoint_and_reset) 保存检查点并重置窗口。"
    : "工具已完成执行；建议先做阶段汇总或调用 load_guard_recover 重置本地窗口。";
  const reasons = (snapshot.hardReasons.length ? snapshot.hardReasons : snapshot.softReasons).join(", ") || "local sliding window";
  const toolTag = toolName ? `, tool=${toolName}` : "";
  return `\n\n[${heading}] ${guidance}\n门阀指标: calls=${snapshot.calls}, inputChars=${snapshot.inputChars}, responseChars=${snapshot.responseChars}, writeBytes=${snapshot.writeBytes}, window=${Math.round(snapshot.durationMs / 1000)}s${toolTag}\n触发原因: ${reasons}`;
}

function attachGateNotice(result, snapshot, level, opts = {}) {
  const banner = renderGateNotice(snapshot, level, opts);
  const copy = result && typeof result === "object" ? { ...result } : { content: [] };
  copy.content = Array.isArray(copy.content) ? copy.content.map((item) => ({ ...item })) : [];

  const revIdx = [...copy.content].reverse().findIndex((item) => item?.type === "text");
  if (revIdx >= 0) {
    const targetIdx = copy.content.length - 1 - revIdx;
    copy.content[targetIdx].text = `${String(copy.content[targetIdx].text || "")}${banner}`;
  } else {
    copy.content.push({ type: "text", text: banner.trim() });
  }
  return copy;
}

const configProxy = new Proxy({}, {
  get: (_t, key) => config[key],
  has: (_t, key) => key in config,
  ownKeys: () => Reflect.ownKeys(config),
  getOwnPropertyDescriptor: (_t, key) => ({ configurable: true, enumerable: true, value: config[key] })
});

const updateStateProxy = new Proxy({}, {
  get: (_t, key) => configManager.updateInfo[key],
  has: (_t, key) => key in configManager.updateInfo
});

export const appContext = {
  getConfig: () => config,
  sync: () => configManager.syncIfModified(),
  update: (patch) => configManager.patchAndSave(patch),
  getUpdateState: () => configManager.updateInfo,
  configProxy,
  updateStateProxy,
  sanitizeToolResponse,
  maskSecretValues,
  resolveGuardedPath,
  checkToolPolicy,
  evaluateSecurityProfile,
  mergeMonotonicPolicy,
  isLoopbackHttpUrl,
  startAuditTrail,
  startReceiptLedger,
  startPressureGuard,
  normalizePressureLimits,
  http,
  fs,
  os,
  path,
  crypto,
  AsyncLocalStorage,
  spawn,
  spawnSync,
  execFile,
  McpServer,
  StreamableHTTPServerTransport,
  StdioServerTransport,
  z,
  attachDesktopBridge,
  invokeDesktopBridge,
  readDesktopBridgeStatus,
  detachDesktopBridge,
  attachBrowserBridge,
  invokeBrowserBridge,
  readBrowserBridgeStatus,
  detachBrowserBridge,
  reattachBrowserBridge,
  startDailyLogger,
  applyTextPatch,
  performFilesystemTask,
  setupPatchBackupTarget,
  saveGeneratedImage,
  locatePaths,
  memoryPaths,
  scanTextMatches,
  buildCodeSkeleton,
  locateRipgrepBinary,
  ripgrepScan,
  readManyFiles,
  patchManyFiles,
  outlineManyFiles,
  searchManyQueries,
  assembleProjectSnapshot,
  diagnoseProject,
  executeChecks,
  composePowerShellCommand,
  composeShellCommand,
  stageTempScript,
  analyzeImageWithModel,
  discoverProxyEndpoint,
  condenseLogText,
  accessSharedMemory,
  trimLocalStorage,
  startOAuthGate,
  IS_WIN,
  ROOT_DIR,
  APP_VERSION,
  IS_STDIO_MODE,
  GITHUB_REPO: REPO_SLUG,
  USER_HOME,
  LOCAL_APPDATA,
  IS_NPM_PKG,
  DATA_DIR,
  CONFIG_PATH,
  TASKS_DIR,
  TMP_CAPTURES_DIR,
  TRASH_DIR,
  CHECKPOINT_DIR,
  FILE_CHECKPOINT_DIR,
  checkpointStore: fileCheckpointStore,
  AUDIT_LOG,
  BRAIN_DIR,
  SPILL_DIR,
  runCapturedCommand: execBuffered,
  captureWindowShot,
  clickWithRetry,
  initializeConfig: () => configManager.bootstrap(),
  config,
  pilotLogger,
  configWatcher: configManager,
  refreshConfigIfStale: () => configManager.syncIfModified(),
  auditLogger,
  fileReceipts,
  mcpCallContext,
  oauth2,
  persistConfigPatch: (patch) => configManager.patchAndSave(patch),
  DEFAULT_WORKSPACE,
  DEFAULT_CWD,
  AGY_BIN,
  GEMINI_CLI_BIN,
  updateState: configManager.updateInfo,
  compareVersions: semverDiff,
  probeUpdates: () => configManager.checkReleaseUpdates(),
  recordAudit,
  resolveAllowedPath,
  loadGuard,
  writeRecoveryPoint,
  renderGateNotice,
  attachGateNotice,
  readTrailingLines: sliceTailLines,
  readTextRange: extractFileLineSlice,
  tasks: taskRegistry.records,
  taskStore: taskRegistry,
  taskProcesses: taskRegistry.processes,
  activeTaskCancels: taskRegistry.cancels,
  MAX_CACHED_TASKS: taskRegistry.limit,
  trimTaskCache: () => taskRegistry.pruneCache(),
  isKnownTaskId: (id) => taskRegistry.isValidId(id),
  storeTask: (task) => taskRegistry.persist(task),
  reapStaleTask: (task) => taskRegistry.markOrphanIfDead(task),
  fetchTask: (id) => {
    const task = taskRegistry.get(id);
    // 列表、等待、状态和取消都不能透露其他调用主体的任务是否存在。
    if (!task || (task.clientId ?? null) !== (currentTaskOwner() ?? null)) { return null; }
    // 项目授权收紧后，旧任务的输出和 Git 状态也应服从新的目录范围。
    if (mcpCallContext.getStore()?.clientRoots !== undefined) {
      try { resolveAllowedPath(task.cwd); }
      catch { return null; }
    }
    return task;
  },
  isProcessLive: checkPidAlive,
  terminateProcessTree: killProcessHierarchy,
  resolveWindowsLaunch: wrapBatchInvocation,
  canUseWindowsSandbox: supportsWinSandboxMode,
  mapAgyEffort: resolveAgyEffortFlag,
  readCurrentConfig: () => configManager.readFreshOrCurrent(),
  FRESH_PATH_CACHE: binaryLocator.pathSnapshot,
  collectPathDirs: () => binaryLocator.readRegistryPathDirs(),
  mergeEnvironmentPath: (envPath) => binaryLocator.enrichEnvPath(envPath),
  pickGlobMatch: (patterns) => binaryLocator.resolveNewestGlob(patterns),
  EXEC_RESOLVE_CACHE: binaryLocator.binCache,
  findExecutable: (cmd) => binaryLocator.locate(cmd),
  findExecutableFresh: (cmd) => binaryLocator.locateUncached(cmd),
  resolveShimTarget: (bin, rels) => binaryLocator.unwrapCmdWrapper(bin, rels),
  probeGeminiCliAuth: (cfg = config) => detectGeminiCliAuth(cfg, USER_HOME),
  BUILTIN_AGENT_PRESETS: agentDispatcher.presets,
  assembleAgentRegistry: () => agentDispatcher.buildRegistry(),
  isBuiltinAgentEnabled: (id, cfg) => agentDispatcher.isBuiltinEnabled(id, cfg),
  collectSkillCatalog: (liveCfg = config) => agentDispatcher.scanLocalSkills(liveCfg),
  expandAgentArguments: interpolateTemplateArgs,
  dispatchAntigravityJob: (opts) => agentDispatcher.runAntigravity(opts),
  dispatchGeminiCliJob: (opts) => agentDispatcher.runGeminiCli(opts),
  appendJobOutput: (task, stream, chunk) => taskRegistry.appendStream(task, stream, chunk),
  reapOrphanJobs: () => taskRegistry.sweepOrphans(),
  sliceNewOutput: sliceIncrementalTail,
  startAsyncJob: (opts) => taskRegistry.spawnAsync(opts),
  runSupervisedCommand: (opts) => taskRegistry.runSyncWithBudget(opts)
};

export function getAppContext() {
  return appContext;
}
