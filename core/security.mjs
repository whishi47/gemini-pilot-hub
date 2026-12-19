// Gemini Pilot Hub - 本地安全边界。
// SPDX-License-Identifier: AGPL-3.0-only
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CASE_FOLD = process.platform === "win32" || process.platform === "darwin";
const PLACEHOLDER_PREFIX = /^(?:REPLACE_WITH_|YOUR_|EXAMPLE|DUMMY|TEST_|CHANGEME|PLACEHOLDER|REDACTED|xxxxxx|000000)/i;
const ENV_NAME = /^[A-Z][A-Z0-9_]{2,}$/;
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const SECURITY_PROFILE_RANK = Object.freeze({ readonly: 0, standard: 1, power: 2 });

// 明确的凭据字段不依赖值的长度、熵或大小写，结构化和文件正文共用同一规则。
const CREDENTIAL_FIELD = /^(?:password|passwd|token|secret|authorization|(?:api|private|secret)[_-]?key|(?:auth|bearer|refresh|access)[_-]?token|client[_-]?secret|secretPath|(?:vision|cli)?geminiApiKey|geminiCliApiKey)$/i;
const MASK_RULES = [
  // 行号前缀和片段截取会使正文无法整体解析为 JSON，逐字段匹配并保留原有引号。
  ["json_credential", /("([\w-]+)"\s*:\s*")((?:[^"\\\r\n]|\\[^\r\n])*)("|$)/gim,
    (full, prefix, key, value, end) => CREDENTIAL_FIELD.test(key) ? prefix + "[REDACTED:secret_value]" + end : full],
  ["pem_key", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{10,16384}?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, () => "[REDACTED:pem_key]"],
  ["anthropic_key", /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g, () => "[REDACTED:anthropic_key]"],
  ["openai_key", /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{24,}\b/g, () => "[REDACTED:openai_key]"],
  ["google_key", /\bAIza[0-9A-Za-z_-]{35}\b/g, () => "[REDACTED:google_key]"],
  ["github_token", /\b(?:gh[pousr]_[A-Za-z0-9_]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/g, () => "[REDACTED:github_token]"],
  ["npm_token", /\bnpm_[A-Za-z0-9]{20,}\b/g, () => "[REDACTED:npm_token]"],
  ["sendgrid_key", /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, () => "[REDACTED:sendgrid_key]"],
  ["oauth_token", /\bgmh_(?:at|rt)_[A-Za-z0-9_-]{24,}\b/g, () => "[REDACTED:oauth_token]"],
  ["secret_path", /\/mcp-[0-9a-f]{24,}\b/gi, () => "/mcp-[REDACTED:secret_path]"],
  ["aws_key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, () => "[REDACTED:aws_key]"],
  ["stripe_key", /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{20,}\b/g, () => "[REDACTED:stripe_key]"],
  ["slack_token", /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, () => "[REDACTED:slack_token]"],
  ["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, () => "[REDACTED:jwt]"],
  ["bearer", /(\bBearer\s+)([A-Za-z0-9._~+/-]{20,}=*)/gi, (_m, prefix, value) => PLACEHOLDER_PREFIX.test(value) ? `${prefix}${value}` : `${prefix}[REDACTED:bearer]`],
  ["url_password", /((?:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/@]{1,64}:)([^@\s/]{4,128})(@)/gi, (_m, prefix, secret, tail) => PLACEHOLDER_PREFIX.test(secret) ? `${prefix}${secret}${tail}` : `${prefix}[REDACTED:url_password]${tail}`],
  ["quoted_secret", /((?:^|[\s"'`,{])(?:[A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|PRIVATE_KEY|CLIENT_SECRET|BEARER_TOKEN|PASSWORD|PASSWD)|token|secret|bearerToken|secretPath|geminiApiKey|visionGeminiApiKey|geminiCliApiKey)["']?\s*[:=]\s*)(["'])([^\s"'()[\]{}]{12,})(\2)/gim, (_m, prefix, quote, value) => SecretMasker.looksReal(value) ? `${prefix}${quote}[REDACTED:secret_value]${quote}` : _m],
  // 单读、批读和搜索结果可能带行号、文件名以及上下文分隔符，保留这些定位信息。转义值按原规则处理。
  ["env_secret", /^((?:(?:[^\r\n]{1,512}?[:-])?\d{1,10}[:-])?[ \t]*(?:export[ \t]+)?[A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|PRIVATE_KEY|CLIENT_SECRET|BEARER_TOKEN|PASSWORD|PASSWD)[ \t]*=[ \t]*)([^\s"'#;,()[\]{}]{12,})([ \t]*(?:#.*)?)$/gm, (_m, prefix, value, suffix) => !value.includes(".") && SecretMasker.looksReal(value) ? `${prefix}[REDACTED:secret_value]${suffix}` : _m],
  ["yaml_secret", /^((?:(?:[^\r\n]{1,512}?[:-])?\d{1,10}[:-])?[ \t]*(?:-[ \t]+)?(?:[a-z0-9_.-]*(?:api[_-]?key|secret[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret|bearer[_-]?token|password|passwd)|secret|token)[ \t]*:[ \t]+)([^\s"'#;,()[\]{}]{8,})([ \t]*(?:#.*)?)$/gim, (_m, prefix, value, suffix) => value.startsWith("${") || value.includes("[REDACTED:") ? _m : `${prefix}[REDACTED:secret_value]${suffix}`]
];

// 数据库事务文件同样可能包含凭据，限定在常见浏览器配置目录内，避免影响普通项目文件。
const CHROMIUM_STORE = /\/(?:(?:chrome|chromium|edge|brave|arc|opera|vivaldi)[^/]*\/user data|(?:\.config|library\/application support)\/(?:google\/)?(?:google-chrome|chrome|chromium|microsoft edge|microsoft-edge|bravesoftware\/brave-browser|opera|vivaldi)[^/]*)\/(?:.*\/)?(?:login data(?: for account)?|cookies|local state|web data)(?:-wal|-shm|-journal)?$/i;
const FIREFOX_STORE = /\/(?:firefox\/profiles|\.mozilla\/firefox)\/[^/]+\/(?:logins\.json|key4\.db|cookies\.sqlite)(?:-wal|-shm|-journal)?$/i;

const WRITE_TOOLS = new Set(["browser_ask_user", "write_file", "edit_file", "batch_edit", "fs_manage", "save_image_asset", "git_action", "cancel_task", "desktop_bring_to_front", "desktop_click", "desktop_drag", "desktop_type_text", "desktop_hotkey", "desktop_scroll", "desktop_run_steps"]);
const SHELL_TOOLS = new Set(["desktop_run_steps", "terminal_session", "mcp_hub", "run_shell", "run_script", "run_checks", "dispatch_antigravity", "dispatch_gemini_cli", "project_diagnostics", "git_action"]);
const FS_ACTIONS = new Set(["mkdir", "move", "copy", "delete", "restore_backup", "restore_checkpoint"]);
const MEMORY_ACTIONS = new Set(["append", "replace_section", "write"]);
const MAINTENANCE_ACTIONS = new Set(["prune", "purge_tasks", "purge_captures", "purge_backups"]);
const WINDOW_ACTIONS = new Set(["launch_app", "kill_app", "bring_to_front", "set_window_frame", "invoke_menu", "clipboard_write", "set_config", "set_value", "start_recording", "stop_recording", "replay_trajectory", "run_steps", "run_script"]);
const WINDOW_SHELL_ACTIONS = new Set(["start_recording", "replay_trajectory", "launch_app", "kill_app", "run_script", "run_steps"]);
const BROWSER_ACTIONS = new Set(["navigate", "click", "type", "select", "dialog", "set_input_files", "download", "pointer", "prepare"]);
const DEVTOOLS_ACTIONS = new Set(["click", "fill", "fill_form", "type_text", "press_key", "drag", "hover", "upload_file", "handle_dialog", "navigate_page", "new_page", "close_page", "evaluate_script", "resize_page", "emulate"]);
const PROCESS_ACTIONS = new Set(["start_detached", "stop_pid", "safe_cleanup"]);
const CLICK_TOOLS = new Set(["desktop_ocr_find", "desktop_find_image", "vision_inspect"]);

function normalizePath(value) {
  const resolved = path.resolve(String(value || ""));
  const trimmed = resolved.replace(/[\\/]+$/, "") || resolved;
  return CASE_FOLD ? trimmed.toLowerCase() : trimmed;
}

/** 工具文本、结构化返回值和日志共用的敏感信息遮蔽器。 */
class SecretMasker {
  static looksReal(value) {
    const text = String(value || "");
    if (text.length < 12 || PLACEHOLDER_PREFIX.test(text) || text.includes("[REDACTED:")) return false;
    if (ENV_NAME.test(text) || /[()[\]{}\s]/.test(text)) return false;
    return !(IDENTIFIER.test(text) && !/\d/.test(text) && text.length < 28);
  }

  maskText(input, enabled = true) {
    const text = typeof input === "string" ? input : String(input ?? "");
    if (!enabled || !text) return { text, redactedCount: 0, types: [] };
    let result = text;
    let count = 0;
    const types = new Set();
    for (const [type, pattern, replacement] of MASK_RULES) {
      pattern.lastIndex = 0;
      result = result.replace(pattern, (...args) => {
        const next = replacement(...args);
        if (next !== args[0]) {
          count += 1;
          types.add(type);
        }
        return next;
      });
    }
    return { text: result, redactedCount: count, types: [...types] };
  }

  maskValue(value, enabled = true, depth = 0, visited = new WeakSet()) {
    if (!enabled || value === null || value === undefined) {
      return { value, redactedCount: 0, types: [] };
    }
    // 极深数据直接折叠，避免栈溢出或未经脱敏透传。
    if (depth > 48) {
      return { value: "[REDACTED:depth]", redactedCount: 1, types: ["depth"] };
    }
    if (typeof value === "string") {
      const hit = this.maskText(value, true);
      return { value: hit.text, redactedCount: hit.redactedCount, types: hit.types };
    }
    if (typeof value !== "object") return { value, redactedCount: 0, types: [] };
    if (visited.has(value)) return { value: "[Circular]", redactedCount: 0, types: [] };
    visited.add(value);
    let count = 0;
    const types = new Set();
    const output = Array.isArray(value) ? [] : {};
    for (const [key, child] of Object.entries(value)) {
      // 结构化凭据不依赖字符串长度、形态或字段顺序。
      const credential = CREDENTIAL_FIELD.test(key);
      const masked = credential && typeof child === "string"
        ? { value: "[REDACTED:secret_value]", redactedCount: 1, types: ["credential"] }
        : this.maskValue(child, true, depth + 1, visited);
      output[key] = masked.value;
      count += masked.redactedCount;
      masked.types.forEach((type) => types.add(type));
    }
    return { value: output, redactedCount: count, types: [...types] };
  }

  /** 解开工具的 JSON 文本封装，再遮蔽各文件正文，避免二次转义导致漏匹配。 */
  maskBlock(text, enabled) {
    // 仅对可能为 JSON 的块解包，保留普通文件和行号文本格式。
    if (enabled && /^\s*[[{]/.test(text)) {
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        // 截断或混合输出仍要逐行遮蔽。
        return this.maskText(text, enabled);
      }
      const hit = this.maskValue(parsed, true);
      const masked = hit.redactedCount ? JSON.stringify(hit.value, null, text.includes("\n") ? 2 : 0) : text;
      return { text: masked, redactedCount: hit.redactedCount, types: hit.types };
    }
    return this.maskText(text, enabled);
  }

  /** 同时保护 MCP 的文本与结构化内容，返回遮蔽后的结果及审计计数。 */
  sanitize(result, enabled = true) {
    if (!result || typeof result !== "object") return { result, redactedCount: 0, types: [] };
    const next = Array.isArray(result) ? [...result] : { ...result };
    let count = 0;
    const types = new Set();
    if (Array.isArray(next.content)) {
      next.content = next.content.map((block) => {
        if (block?.type !== "text" || typeof block.text !== "string") return block;
        const hit = this.maskBlock(block.text, enabled);
        count += hit.redactedCount;
        hit.types.forEach((type) => types.add(type));
        return { ...block, text: hit.text };
      });
    }
    if (next.structuredContent && typeof next.structuredContent === "object") {
      const hit = this.maskValue(next.structuredContent, enabled);
      count += hit.redactedCount;
      hit.types.forEach((type) => types.add(type));
      next.structuredContent = hit.value;
    }
    return { result: next, redactedCount: count, types: [...types] };
  }
}

class PathPolicy {
  constructor({ userHome = os.homedir(), dataDir = "", blockedPaths = [], allowedSensitivePaths = [] } = {}) {
    this.userHome = userHome;
    this.dataDir = dataDir;
    this.blockedPaths = blockedPaths || [];
    this.allowedSensitivePaths = allowedSensitivePaths || [];
    this.rules = this.#buildRules();
  }

  #buildRules() {
    const dirs = [];
    const files = [];
    const homeDirs = [
      ".ssh", ".gnupg", ".aws", ".kube", ".cloudflared",
      [".config", "gh"], [".config", "gcloud"], [".config", "op"],
      [".local", "share", "keyrings"], ["Library", "Keychains"],
      ["AppData", "Roaming", "Microsoft", "Credentials"],
      ["AppData", "Local", "Microsoft", "Credentials"],
      ["AppData", "Roaming", "Microsoft", "Vault"]
    ];
    for (const segments of homeDirs) {
      const parts = Array.isArray(segments) ? segments : [segments];
      dirs.push(path.join(this.userHome, ...parts));
    }
    const homeFiles = [
      ".npmrc", ".netrc", ".pypirc", ".git-credentials",
      [".docker", "config.json"], [".codex", "auth.json"],
      [".gemini", "oauth_creds.json"], [".claude", ".credentials.json"]
    ];
    for (const segments of homeFiles) {
      const parts = Array.isArray(segments) ? segments : [segments];
      files.push(path.join(this.userHome, ...parts));
    }
    if (this.dataDir) {
      // 防止通过普通文件工具改写恢复记录或跨客户端读取状态。
      for (const name of ["file_checkpoints", "context_checkpoints", "edit_backups", "client-data", "handoff", "tasks"]) {
        dirs.push(path.join(this.dataDir, name));
      }
      dirs.push(path.join(this.dataDir, "usage-profile"));
      dirs.push(path.join(this.dataDir, "usage-profiles"));
      for (const name of ["config.json", "config.json.tmp", "oauth-state.json", "oauth-state.json.tmp", "tunnel-config.yml", "current-public-url.txt", "current-quota-panel-url.txt", "hud-accounts.json", "file-receipts.jsonl", "file-receipts.jsonl.1", "audit.jsonl", "audit.jsonl.1", "audit.log", "audit.log.1"]) {
        files.push(path.join(this.dataDir, name));
      }
    }
    for (const raw of this.blockedPaths) {
      if (typeof raw === "string" && raw.trim()) dirs.push(path.resolve(raw.trim()));
    }
    return { dirs, files };
  }

  #isInside(candidate, base) {
    const child = normalizePath(candidate);
    const parent = normalizePath(base);
    return child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
  }

  inspect(targetPath) {
    const resolved = path.resolve(String(targetPath || ""));
    for (const allowance of this.allowedSensitivePaths) {
      if (allowance && this.#isInside(resolved, allowance)) return { blocked: false, reason: null };
    }
    for (const dir of this.rules.dirs) {
      if (this.#isInside(resolved, dir)) return { blocked: true, reason: `已拦截敏感凭据目录："${dir}"` };
    }
    const normalizedResolved = normalizePath(resolved);
    for (const file of this.rules.files) {
      const normalizedFile = normalizePath(file);
      if (normalizedResolved === normalizedFile) return { blocked: true, reason: `已拦截敏感凭据文件："${file}"` };
      // 敏感配置旁车文件可能携带同一份凭据，读取和写入都必须拦截。
      if (normalizedResolved.startsWith(`${normalizedFile}.`) || normalizedResolved.startsWith(`${normalizedFile}~`)) {
        return { blocked: true, reason: `已拦截敏感凭据旁车文件："${file}"` };
      }
    }
    const browserPath = resolved.replaceAll("\\", "/");
    if (CHROMIUM_STORE.test(browserPath) || FIREFOX_STORE.test(browserPath)) {
      return { blocked: true, reason: "浏览器凭据与 Cookie 存储访问已被敏感路径防护拦截。" };
    }
    return { blocked: false, reason: null };
  }

  // 每层授权分别保留配置路径和真实路径，兼容项目目录本身是链接的情况。
  #expandRoots(allowedRoots) {
    return [...new Set(allowedRoots.flatMap((root) => {
      const normalized = normalizePath(root);
      const candidates = [normalized];
      const absRoot = path.resolve(root);
      try {
        const real = normalizePath(fs.realpathSync(absRoot));
        if (!candidates.includes(real)) candidates.push(real);
      } catch {}
      if (process.platform === "win32" && typeof fs.realpathSync?.native === "function") {
        try {
          const nativeReal = normalizePath(fs.realpathSync.native(absRoot));
          if (!candidates.includes(nativeReal)) candidates.push(nativeReal);
        } catch {}
      }
      return candidates;
    }))];
  }

  /** 文件操作的原始路径和每一处链接目标都须同时满足全局与当前客户端授权。 */
  resolve(targetPath, { allowAllPaths = false, allowedRoots = [], clientRoots, sensitivePathGuard = true } = {}) {
    if (!targetPath || typeof targetPath !== "string") throw new Error("必须提供路径。");
    const resolved = path.resolve(targetPath);
    const scopes = [];
    // 全局放开路径时，独立客户端仍可限定自己的项目范围。
    if (!allowAllPaths) { scopes.push(this.#expandRoots(allowedRoots)); }
    if (clientRoots !== undefined) {
      // 禁止将空值、相对路径解析为服务进程的工作目录。
      if (!Array.isArray(clientRoots) || !clientRoots.every(isClientRoot)) {
        throw new Error("客户端 allowedRoots 必须是绝对路径数组。");
      }
      scopes.push(this.#expandRoots(clientRoots));
    }
    const insideRoots = (candidate) => {
      const normalized = normalizePath(candidate);
      return scopes.every(roots => roots.some(root =>
        normalized === root || normalized.startsWith(root.endsWith(path.sep) ? root : root + path.sep)));
    };
    if (!insideRoots(resolved)) {
      throw new Error(`访问被拒绝："${resolved}" 不在 allowedRoots 内`);
    }
    const assertSafe = (candidate) => {
      if (!sensitivePathGuard) return;
      const verdict = this.inspect(candidate);
      if (verdict.blocked) throw new Error(`访问被拒绝（SensitivePathGuard）：${verdict.reason}`);
    };
    assertSafe(resolved);

    const parsed = path.parse(resolved);
    const segments = resolved.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
    let current = parsed.root;
    for (let index = 0; index < segments.length; index++) {
      current = path.join(current, segments[index]);
      let stat;
      try { stat = fs.lstatSync(current); } catch { break; }
      if (!stat.isSymbolicLink()) continue;
      let destination;
      try {
        destination = fs.realpathSync(current);
      } catch {
        try {
          destination = path.resolve(path.dirname(current), fs.readlinkSync(current));
        } catch {
          throw new Error(`访问被拒绝：无法读取悬空链接 "${current}"`);
        }
      }
      const remainder = segments.slice(index + 1);
      const effective = remainder.length ? path.join(destination, ...remainder) : destination;
      if (!insideRoots(effective)) {
        throw new Error(`访问被拒绝："${resolved}" 经符号链接指向 allowedRoots 之外（${effective}）`);
      }
      assertSafe(effective);
    }
    return resolved;
  }
}

class PolicyGuard {
  static allow(name, args, policy) {
    const tool = String(name || "");
    const action = String(args?.action || "").toLowerCase();
    const profile = evaluateSecurityProfile(policy.securityProfile, { readOnlyMode: policy.readOnlyMode });
    // 共享设备和浏览器动作可能触发外部调用，在暂停及只读时统一拒绝。
    const external = tool.startsWith("browser_") || tool === "vision_inspect";
    const mutation = external || this.#isMutation(tool, action, args);
    if (policy.pauseWrites && (mutation || SHELL_TOOLS.has(tool))) {
      return { allowed: false, code: "WRITES_PAUSED", status: 423, reason: `策略已锁定（423 Locked）：写入和执行当前已暂停（${tool}）。` };
    }
    if (profile === "readonly" && mutation) {
      return { allowed: false, code: "READ_ONLY", reason: `只读策略已拦截：${tool}。` };
    }
    const interactive = external || (tool.startsWith("desktop_") && mutation);
    if (profile === "standard" && (interactive || this.#standardBlocked(tool, action, args))) {
      return { allowed: false, code: "STANDARD_RESTRICTED", reason: `standard 策略已拦截执行类操作：${tool}。` };
    }
    if (policy.disableShell) {
      const hit = this.#shellBlock(tool, action, args);
      if (hit) return { allowed: false, reason: `策略已拦截：${hit}` };
    }
    if (policy.readOnlyMode) {
      const hit = this.#readOnlyBlock(tool, action, args);
      if (hit) return { allowed: false, reason: `策略已拦截：${hit}` };
    }
    return { allowed: true, reason: null };
  }

  static #isMutation(tool, action, args) {
    // 三种恢复动作都会创建本地文件，均须遵守只读与写入暂停策略。
    if (tool === "load_guard_recover") { return true; }
    if (WRITE_TOOLS.has(tool) || SHELL_TOOLS.has(tool)) return true;
    if (tool === "fs_manage" && FS_ACTIONS.has(action)) return true;
    if (tool === "manage_process" && PROCESS_ACTIONS.has(action)) return true;
    if (tool === "dispatch_agent" && action === "run") return true;
    if (tool === "wait_task" && args?.sendInput !== undefined && args.sendInput !== "") return true;
    if (tool === "local_memory" && MEMORY_ACTIONS.has(action)) return true;
    if (tool === "desktop_window_control" && WINDOW_ACTIONS.has(action)) return true;
    if (tool === "desktop_clipboard" && (action === "write" || args?.text !== undefined || args?.image_path || args?.file_path)) return true;
    if (tool === "browser_cua" && BROWSER_ACTIONS.has(action)) return true;
    if (tool === "browser_devtools" && (DEVTOOLS_ACTIONS.has(action) || args?.reconnect || args?.browserUrl)) return true;
    if (tool === "terminal_session" && ["start", "send", "close"].includes(action)) return true;
    if (tool === "mcp_hub" && ["call", "reconnect"].includes(action)) return true;
    return CLICK_TOOLS.has(tool) && args?.click === true;
  }

  static #standardBlocked(tool, action, args) {
    // 窗口由各客户端共享，仅 power 允许清空全局统计。
    if (tool === "load_guard_recover" && action !== "checkpoint") { return true; }
    if (SHELL_TOOLS.has(tool) || tool === "terminal_session" || tool === "mcp_hub") return true;
    if (tool === "dispatch_agent" && action === "run") return true;
    if (tool === "wait_task" && args?.sendInput !== undefined && args.sendInput !== "") return true;
    if (tool === "manage_process" && PROCESS_ACTIONS.has(action)) return true;
    if (tool === "batch_edit" && (args?.verify || args?.verifyCommand)) return true;
    return tool === "desktop_window_control" && WINDOW_SHELL_ACTIONS.has(action);
  }

  static #shellBlock(tool, action, args) {
    if (SHELL_TOOLS.has(tool)) return `执行类工具 ${tool} 当前已禁用，请在 config.json 中重新启用。`;
    if (tool === "dispatch_agent" && (action === "run" || !action)) return "Agent 派发执行在 disableShell=true 时不可用。";
    if (tool === "batch_edit" && (args?.verify || args?.verifyCommand)) return "batch_edit 的校验命令会执行 Shell，当前已禁用。";
    if (tool === "desktop_window_control" && WINDOW_SHELL_ACTIONS.has(action)) return `desktop_window_control(${action}) 当前已禁用。`;
    if (tool === "manage_process" && PROCESS_ACTIONS.has(action)) return `manage_process(${action}) 当前已禁用。`;
    if (tool === "wait_task" && args?.sendInput !== undefined && args?.sendInput !== "") return "wait_task(sendInput) 当前已禁用。";
    return null;
  }

  static #readOnlyBlock(tool, action, args) {
    if (WRITE_TOOLS.has(tool)) return `只读模式已激活（${tool}）。`;
    if (SHELL_TOOLS.has(tool)) return `只读模式禁止执行类工具 ${tool}。`;
    if (tool === "manage_process" && PROCESS_ACTIONS.has(action)) return `只读模式禁止 manage_process(${action})。`;
    if (tool === "dispatch_agent" && (action === "run" || !action)) return "只读模式禁止 dispatch_agent(run)。";
    if (CLICK_TOOLS.has(tool) && args?.click === true) return `只读模式禁止 ${tool}(click=true)。`;
    if (tool === "wait_task" && args?.sendInput !== undefined && args?.sendInput !== "") return "只读模式禁止 wait_task(sendInput)。";
    if (tool === "fs_manage" && FS_ACTIONS.has(action)) return `只读模式禁止 fs_manage(${action})。`;
    if (tool === "local_memory" && MEMORY_ACTIONS.has(action)) return `只读模式禁止 local_memory(${action})。`;
    if (tool === "hub_maintenance" && MAINTENANCE_ACTIONS.has(action)) return `只读模式禁止 hub_maintenance(${action})。`;
    if (tool === "desktop_window_control" && WINDOW_ACTIONS.has(action)) return `只读模式禁止 desktop_window_control(${action})。`;
    if (tool === "desktop_clipboard" && (action === "write" || args?.text !== undefined || args?.image_path || args?.file_path)) return "只读模式禁止写入剪贴板。";
    if (tool === "browser_cua" && BROWSER_ACTIONS.has(action)) return `只读模式禁止 browser_cua(${action})。`;
    if (tool === "browser_devtools" && DEVTOOLS_ACTIONS.has(action)) return `只读模式禁止 browser_devtools(${action})。`;
    return null;
  }
}

class AuditTrail {
  constructor({ dataDir, maxBytes = 5 * 1024 * 1024, getSecretShieldEnabled = () => true } = {}) {
    this.jsonlPath = path.join(dataDir, "audit.jsonl");
    this.legacyLogPath = path.join(dataDir, "audit.log");
    this.maxBytes = maxBytes;
    this.shieldEnabled = getSecretShieldEnabled;
    this.masker = new SecretMasker();
    fs.mkdirSync(dataDir, { recursive: true });
  }

  #rotate(file) {
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > this.maxBytes) {
        const backup = `${file}.1`;
        // 同目录 rename 直接替换上一份归档，避免先删后写的空档。
        fs.renameSync(file, backup);
      }
    } catch {}
  }

  log(tool, detail, meta = {}) {
    const enabled = Boolean(this.shieldEnabled());
    const safeDetail = typeof detail === "string"
      ? this.masker.maskText(detail.slice(0, 1200), enabled).text
      : this.masker.maskValue(detail ?? null, enabled).value;
    const entry = {
      ts: new Date().toISOString(),
      tool: String(tool || "unknown"),
      ok: meta.ok !== false,
      durationMs: typeof meta.durationMs === "number" ? meta.durationMs : undefined,
      requestId: meta.requestId || undefined,
      principal: meta.principal || undefined,
      redactedCount: meta.redactedCount || 0,
      blockedBy: meta.blockedBy || undefined,
      detail: safeDetail
    };
    try {
      this.#rotate(this.jsonlPath);
      fs.appendFileSync(this.jsonlPath, JSON.stringify(entry) + "\n", "utf8");
    } catch {}
    try {
      this.#rotate(this.legacyLogPath);
      const text = typeof safeDetail === "string" ? safeDetail : JSON.stringify(safeDetail);
      fs.appendFileSync(this.legacyLogPath, `[${entry.ts}] ${entry.tool}: ${text}\n`, "utf8");
    } catch {}
    return entry;
  }

  readRecent({ limit = 100, tool = "", onlyErrors = false } = {}) {
    const cap = Math.max(1, Math.min(500, Number(limit) || 100));
    if (!fs.existsSync(this.jsonlPath)) return [];
    try {
      const size = fs.statSync(this.jsonlPath).size;
      const length = Math.min(size, 512 * 1024);
      const buffer = Buffer.allocUnsafe(length);
      const fd = fs.openSync(this.jsonlPath, "r");
      // 审计文件可能在 stat 后轮换，只解析实际读取到的记录。
      let bytesRead;
      try { bytesRead = fs.readSync(fd, buffer, 0, length, Math.max(0, size - length)); } finally { fs.closeSync(fd); }
      const lines = buffer.toString("utf8", 0, bytesRead).split(/\r?\n/).filter(Boolean);
      if (size > length && lines.length) lines.shift();
      const filter = String(tool || "").trim().toLowerCase();
      const rows = [];
      for (let index = lines.length - 1; index >= 0 && rows.length < cap; index--) {
        try {
          const row = JSON.parse(lines[index]);
          if (onlyErrors && row.ok !== false) continue;
          if (filter && !String(row.tool || "").toLowerCase().includes(filter)) continue;
          rows.push(row);
        } catch {}
      }
      return rows;
    } catch {
      return [];
    }
  }
}

/** 以调用主体、操作、路径与请求键标识文件写入，跨进程同步近期回执。 */
class ReceiptLedger {
  constructor({ dataDir, maxBytes = 5 * 1024 * 1024, dedupeWindowMs = 60_000, currentOwner = () => "" } = {}) {
    this.currentOwner = currentOwner;
    this.receiptsPath = path.join(dataDir, "file-receipts.jsonl");
    this.maxBytes = maxBytes;
    this.windowMs = dedupeWindowMs;
    this.recent = new Map();
    fs.mkdirSync(dataDir, { recursive: true });
    this.#refresh();
  }

  #refresh() {
    const stat = fs.statSync(this.receiptsPath, { throwIfNoEntry: false });
    const signature = stat ? [stat.ino, stat.size, stat.mtimeMs].join(":") : "";
    // 同一文件的写锁覆盖查重和记录，持锁后才能判断其他实例是否刚提交回执。
    if (this.signature === signature) { return; }
    // 重启与日志轮转后仅恢复近期回执，损坏的末行不影响已完整写入的记录。
    for (const file of [`${this.receiptsPath}.1`, this.receiptsPath]) {
      if (!fs.existsSync(file)) { continue; }
      const fd = fs.openSync(file, "r");
      try {
        const size = fs.fstatSync(fd).size;
        const tail = Buffer.alloc(Math.min(size, 512 * 1024));
        fs.readSync(fd, tail, 0, tail.length, size - tail.length);
        for (const row of tail.toString("utf8").trimEnd().split("\n").slice(-300)) {
          let receipt;
          try { receipt = JSON.parse(row); } catch { continue; }
          const atMs = Date.parse(receipt?.ts);
          if (receipt?.dedupeHash && Number.isFinite(atMs) && atMs <= Date.now()) {
            this.recent.set(receipt.dedupeHash, { atMs, receipt });
          }
        }
      } finally { fs.closeSync(fd); }
    }
    this.signature = signature;
    this.#prune();
  }

  #hash(value) {
    return crypto.createHash("sha256").update(value).digest("hex");
  }

  #prune() {
    const now = Date.now();
    for (const [key, entry] of this.recent) {
      if (now - entry.atMs > Math.max(this.windowMs, 300_000)) this.recent.delete(key);
    }
    while (this.recent.size > 300) {
      const oldest = this.recent.keys().next().value;
      if (oldest === undefined) break;
      this.recent.delete(oldest);
    }
  }

  computeFileSha256(filePath) {
    try {
      return fs.existsSync(filePath) ? this.#hash(fs.readFileSync(filePath)) : null;
    } catch {
      return null;
    }
  }

  /** 显式请求键只允许成功一次，隐式去重仅适用于同一主体且文件未变化的短期重试。 */
  checkDuplicate({ op, filePath, payload, idempotencyKey = "" }) {
    this.#refresh();
    this.#prune();
    const payloadHash = this.#hash(Buffer.from(String(payload ?? ""), "utf8"));
    const normalized = CASE_FOLD ? path.resolve(filePath).toLowerCase() : path.resolve(filePath);
    const owner = this.currentOwner();
    const scope = owner ? owner + ":" : "";
    const key = this.#hash(scope + (idempotencyKey
      ? `idem:${op}:${normalized}:${String(idempotencyKey).slice(0, 128)}`
      : `auto:${op}:${normalized}:${payloadHash}`));
    const prior = this.recent.get(key);
    if (!prior) return { duplicate: false, key, payloadHash };
    if (Date.now() - prior.atMs > (idempotencyKey ? 300_000 : this.windowMs)) return { duplicate: false, key, payloadHash };
    // 同一个业务键不能用于提交不同内容。
    if (idempotencyKey && prior.receipt.payloadHash !== payloadHash) {
      throw new Error("IDEMPOTENCY_CONFLICT 该幂等键已用于其他内容");
    }
    // 后续写入或删除不会使已成功的显式请求重新生效。
    if (idempotencyKey) {
      return { duplicate: true, key, payloadHash, priorReceipt: prior.receipt };
    }
    const current = this.computeFileSha256(filePath);
    if (current && prior.receipt.sha256After && current === prior.receipt.sha256After) {
      return { duplicate: true, key, payloadHash, priorReceipt: prior.receipt };
    }
    return { duplicate: false, key, payloadHash };
  }

  /** 持久化已提交的文件摘要，落盘失败时告知调用者先检查结果，避免盲目重试。 */
  record({ op, filePath, sha256Before, sha256After, bytesBefore, bytesAfter, changed, key, payloadHash }) {
    const receipt = {
      id: `rcpt_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`,
      ts: new Date().toISOString(),
      op,
      filePath,
      sha256Before: sha256Before || null,
      sha256After: sha256After || null,
      bytesBefore: bytesBefore ?? 0,
      bytesAfter: bytesAfter ?? 0,
      changed: Boolean(changed),
      dedupeHash: key || undefined,
      payloadHash
    };
    if (key) this.recent.set(key, { atMs: Date.now(), receipt });
    try {
      if (fs.existsSync(this.receiptsPath) && fs.statSync(this.receiptsPath).size > this.maxBytes) {
        const backup = `${this.receiptsPath}.1`;
        fs.renameSync(this.receiptsPath, backup);
      }
      fs.appendFileSync(this.receiptsPath, JSON.stringify(receipt) + "\n", {encoding:"utf8", mode:0o600});
    } catch (error) {
      throw new Error("文件已写入，但回执保存失败，请重新读取文件核对，勿重复提交", { cause: error });
    }
    return receipt;
  }
}

const masker = new SecretMasker();

/**
 * 规范化安全档位，未知非空值必须降级为只读以保持 fail-closed。
 * @param {string|undefined|null} profile 配置中的安全档位
 * @param {{readOnlyMode?: boolean}} options 兼容旧版只读开关
 * @returns {string} power、standard 或 readonly
 */
export function evaluateSecurityProfile(profile, { readOnlyMode = false } = {}) {
  if (readOnlyMode) return "readonly";
  const normalized = String(profile === undefined ? "power" : profile).trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(SECURITY_PROFILE_RANK, normalized) ? normalized : "readonly";
}

/**
 * 只允许浏览器调试桥接使用本机回环 HTTP 地址，避免把远端内网请求当作本地调试端点。
 * @param {string} rawUrl 待检查 URL
 * @returns {boolean} 是否为回环 HTTP(S) 地址
 */
export function isLoopbackHttpUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || "").trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return !parsed.username && !parsed.password &&
      new Set(["127.0.0.1", "localhost", "::1", "[::1]"]).has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** 客户端授权目录必须独立于服务的启动位置，Windows 路径还需指定盘符或共享根。 */
export function isClientRoot(value) {
  return typeof value === "string" && path.isAbsolute(value) && !value.includes("\0")
    && (process.platform !== "win32" || path.parse(value).root.length > 1);
}

/** 仅缺省时继承全部可见工具，显式空数组或无效类型均不授权。 */
function intersectTools(globalTools, clientTools) {
  const lists = [globalTools, clientTools].filter(list => list !== undefined);
  if (!lists.length) { return undefined; }
  // 不能用字符串的 includes 做工具名授权。
  if (!lists.every(Array.isArray)) { return []; }
  return lists[0].filter(name => typeof name === "string" && lists.every(list => list.includes(name)));
}

/**
 * 合并全局与客户端策略，只允许客户端进一步收紧权限。
 * @param {object|string} globalPolicy 全局策略或安全档位
 * @param {object|string} clientPolicy 客户端策略或安全档位
 * @returns {object} 收紧后的完整策略
 */
export function mergeMonotonicPolicy(globalPolicy = {}, clientPolicy = {}) {
  const global = typeof globalPolicy === "string" ? { securityProfile: globalPolicy } : (globalPolicy || {});
  const client = typeof clientPolicy === "string" ? { securityProfile: clientPolicy } : (clientPolicy || {});
  const globalProfile = evaluateSecurityProfile(global.securityProfile, { readOnlyMode: global.readOnlyMode });
  const clientProfile = evaluateSecurityProfile(client.securityProfile, { readOnlyMode: client.readOnlyMode });
  const profile = SECURITY_PROFILE_RANK[clientProfile] < SECURITY_PROFILE_RANK[globalProfile] ? clientProfile : globalProfile;
  // 未配置和空数组维持兼容，错误类型不得意外放开全部工具。
  const asGroups = value => value === undefined ? [] : Array.isArray(value)
    ? value.map(group => String(group).trim().toLowerCase()) : ["!none"];
  const globalGroups = asGroups(global.enabledToolGroups);
  const clientGroups = asGroups(client.enabledToolGroups);
  const enabledToolGroups = globalGroups.length === 0
    ? clientGroups
    : clientGroups.length === 0
      ? globalGroups
      : globalGroups.filter((group) => clientGroups.includes(group));
  return {
    ...global,
    securityProfile: profile,
    pauseWrites: Boolean(global.pauseWrites) || Boolean(client.pauseWrites),
    disableShell: Boolean(global.disableShell) || Boolean(client.disableShell),
    readOnlyMode: Boolean(global.readOnlyMode) || Boolean(client.readOnlyMode),
    enabledTools: intersectTools(global.enabledTools, client.enabledTools),
    // 空配置代表全部开放，两个白名单无交集则用不可匹配的组显式拒绝。
    enabledToolGroups: globalGroups.length && clientGroups.length && !enabledToolGroups.length
      ? ["!none"] : enabledToolGroups
  };
}

export function maskSecretValues(input, { enabled = true } = {}) {
  return masker.maskText(input, enabled);
}

export function maskNestedSecrets(value, { enabled = true, maxDepth = 8 } = {}, depth = 0) {
  return masker.maskValue(value, enabled, depth, new WeakSet());
}

export function sanitizeToolResponse(result, { enabled = true } = {}) {
  return masker.sanitize(result, enabled);
}

export function assembleProtectedPathRules({ userHome = os.homedir(), dataDir = "", extraBlocked = [] } = {}) {
  return new PathPolicy({ userHome, dataDir, blockedPaths: extraBlocked }).rules;
}

export function isProtectedPath(targetPath, options = {}) {
  return new PathPolicy(options).inspect(targetPath);
}

export function resolveGuardedPath(targetPath, options = {}) {
  const policy = new PathPolicy(options);
  return policy.resolve(targetPath, options);
}

export function checkToolPolicy(toolName, args = {}, policy = {}) {
  return PolicyGuard.allow(toolName, args, policy);
}

export function startAuditTrail(options = {}) {
  return new AuditTrail(options);
}

export function startReceiptLedger(options = {}) {
  return new ReceiptLedger(options);
}
