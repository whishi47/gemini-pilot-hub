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

const MASK_RULES = [
  ["pem_key", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{10,16384}?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, () => "[REDACTED:pem_key]"],
  ["anthropic_key", /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g, () => "[REDACTED:anthropic_key]"],
  ["openai_key", /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{24,}\b/g, () => "[REDACTED:openai_key]"],
  ["google_key", /\bAIza[0-9A-Za-z_-]{35}\b/g, () => "[REDACTED:google_key]"],
  ["github_token", /\b(?:gh[pousr]_[A-Za-z0-9_]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/g, () => "[REDACTED:github_token]"],
  ["npm_token", /\bnpm_[A-Za-z0-9]{20,}\b/g, () => "[REDACTED:npm_token]"],
  ["oauth_token", /\bgmh_(?:at|rt)_[A-Za-z0-9_-]{24,}\b/g, () => "[REDACTED:oauth_token]"],
  ["secret_path", /\/mcp-[0-9a-f]{24,}\b/gi, () => "/mcp-[REDACTED:secret_path]"],
  ["aws_key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, () => "[REDACTED:aws_key]"],
  ["stripe_key", /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{20,}\b/g, () => "[REDACTED:stripe_key]"],
  ["slack_token", /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, () => "[REDACTED:slack_token]"],
  ["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, () => "[REDACTED:jwt]"],
  ["bearer", /(\bBearer\s+)([A-Za-z0-9._~+/-]{20,}=*)/gi, (_m, prefix, value) => PLACEHOLDER_PREFIX.test(value) ? `${prefix}${value}` : `${prefix}[REDACTED:bearer]`],
  ["url_password", /((?:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/@]{1,64}:)([^@\s/]{4,128})(@)/gi, (_m, prefix, secret, tail) => PLACEHOLDER_PREFIX.test(secret) ? `${prefix}${secret}${tail}` : `${prefix}[REDACTED:url_password]${tail}`],
  ["quoted_secret", /((?:^|[\s"'`,{])(?:[A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|PRIVATE_KEY|CLIENT_SECRET|BEARER_TOKEN|PASSWORD|PASSWD)|bearerToken|secretPath|geminiApiKey|visionGeminiApiKey|geminiCliApiKey)["']?\s*[:=]\s*)(["'])([^\s"'()[\]{}]{12,})(\2)/gim, (_m, prefix, quote, value) => SecretMasker.looksReal(value) ? `${prefix}${quote}[REDACTED:secret_value]${quote}` : _m],
  ["env_secret", /^([ \t]*(?:export[ \t]+)?[A-Z][A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|PRIVATE_KEY|CLIENT_SECRET|BEARER_TOKEN|PASSWORD|PASSWD)[ \t]*=[ \t]*)([^\s"'#;,()[\]{}]{12,})([ \t]*(?:#.*)?)$/gm, (_m, prefix, value, suffix) => !value.includes(".") && SecretMasker.looksReal(value) ? `${prefix}[REDACTED:secret_value]${suffix}` : _m]
];

const BROWSER_STORE = /(?:[\\/](?:chrome|chromium|edge|brave|arc|opera|vivaldi)[^\\/]*[\\/]user data[\\/].*(?:login data|cookies|local state|web data|network[\\/]cookies)|[\\/]firefox[\\/]profiles[\\/][^\\/]+[\\/](?:logins\.json|key4\.db|cookies\.sqlite))$/i;

const WRITE_TOOLS = new Set(["write_file", "edit_file", "batch_edit", "git_action", "cancel_task", "desktop_bring_to_front", "desktop_click", "desktop_drag", "desktop_type_text", "desktop_hotkey", "desktop_scroll", "desktop_run_steps"]);
const SHELL_TOOLS = new Set(["run_shell", "run_script", "run_checks", "dispatch_antigravity", "dispatch_gemini_cli", "project_diagnostics", "git_action"]);
const FS_ACTIONS = new Set(["mkdir", "move", "copy", "delete", "restore_backup"]);
const MEMORY_ACTIONS = new Set(["append", "replace_section", "write"]);
const MAINTENANCE_ACTIONS = new Set(["prune", "purge_tasks", "purge_captures", "purge_backups"]);
const WINDOW_ACTIONS = new Set(["launch_app", "kill_app", "bring_to_front", "set_window_frame", "invoke_menu", "clipboard_write", "set_config", "set_value", "start_recording", "stop_recording", "replay_trajectory", "run_steps", "run_script"]);
const WINDOW_SHELL_ACTIONS = new Set(["launch_app", "kill_app", "run_script", "run_steps"]);
const BROWSER_ACTIONS = new Set(["navigate", "click", "type", "select", "dialog", "set_input_files", "download", "pointer", "prepare"]);
const DEVTOOLS_ACTIONS = new Set(["click", "fill", "fill_form", "type_text", "press_key", "drag", "hover", "upload_file", "handle_dialog", "navigate_page", "new_page", "close_page", "evaluate_script", "resize_page", "emulate"]);
const PROCESS_ACTIONS = new Set(["start_detached", "stop_pid", "safe_cleanup"]);
const CLICK_TOOLS = new Set(["desktop_ocr_find", "desktop_find_image", "vision_inspect"]);

function normalizePath(value) {
  const resolved = path.resolve(String(value || ""));
  const trimmed = resolved.replace(/[\\/]+$/, "") || resolved;
  return CASE_FOLD ? trimmed.toLowerCase() : trimmed;
}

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
    if (!enabled || depth > 8 || value === null || value === undefined) {
      return { value, redactedCount: 0, types: [] };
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
      const masked = this.maskValue(child, true, depth + 1, visited);
      output[key] = masked.value;
      count += masked.redactedCount;
      masked.types.forEach((type) => types.add(type));
    }
    return { value: output, redactedCount: count, types: [...types] };
  }

  sanitize(result, enabled = true) {
    if (!result || typeof result !== "object") return { result, redactedCount: 0, types: [] };
    const next = Array.isArray(result) ? [...result] : { ...result };
    let count = 0;
    const types = new Set();
    if (Array.isArray(next.content)) {
      next.content = next.content.map((block) => {
        if (block?.type !== "text" || typeof block.text !== "string") return block;
        const hit = this.maskText(block.text, enabled);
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
      dirs.push(path.join(this.dataDir, "usage-profile"));
      dirs.push(path.join(this.dataDir, "usage-profiles"));
      for (const name of ["config.json", "config.json.tmp", "oauth-state.json", "oauth-state.json.tmp", "tunnel-config.yml", "current-public-url.txt", "hud-accounts.json"]) {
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
    for (const file of this.rules.files) {
      if (normalizePath(resolved) === normalizePath(file)) return { blocked: true, reason: `已拦截敏感凭据文件："${file}"` };
    }
    if (BROWSER_STORE.test(resolved)) {
      return { blocked: true, reason: "浏览器凭据与 Cookie 存储访问已被敏感路径防护拦截。" };
    }
    return { blocked: false, reason: null };
  }

  resolve(targetPath, { allowAllPaths = false, allowedRoots = [], sensitivePathGuard = true } = {}) {
    if (!targetPath || typeof targetPath !== "string") throw new Error("必须提供路径。");
    const resolved = path.resolve(targetPath);
    const roots = [...new Set((allowedRoots || []).flatMap((root) => {
      const normalized = normalizePath(root);
      try {
        const real = normalizePath(fs.realpathSync(path.resolve(root)));
        return real === normalized ? [normalized] : [normalized, real];
      } catch {
        return [normalized];
      }
    }))];
    const insideRoots = (candidate) => {
      const normalized = normalizePath(candidate);
      return roots.some((root) => normalized === root || normalized.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
    };
    if (!allowAllPaths && !insideRoots(resolved)) {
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
      if (!allowAllPaths && !insideRoots(effective)) {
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
        try { fs.rmSync(backup, { force: true }); } catch {}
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
      try { fs.readSync(fd, buffer, 0, length, Math.max(0, size - length)); } finally { fs.closeSync(fd); }
      const lines = buffer.toString("utf8").split(/\r?\n/).filter(Boolean);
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

class ReceiptLedger {
  constructor({ dataDir, maxBytes = 5 * 1024 * 1024, dedupeWindowMs = 60_000 } = {}) {
    this.receiptsPath = path.join(dataDir, "file-receipts.jsonl");
    this.maxBytes = maxBytes;
    this.windowMs = dedupeWindowMs;
    this.recent = new Map();
    fs.mkdirSync(dataDir, { recursive: true });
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

  checkDuplicate({ op, filePath, payload, idempotencyKey = "" }) {
    this.#prune();
    const payloadHash = this.#hash(Buffer.from(String(payload ?? ""), "utf8"));
    const normalized = CASE_FOLD ? path.resolve(filePath).toLowerCase() : path.resolve(filePath);
    const key = idempotencyKey
      ? `idem:${op}:${normalized}:${String(idempotencyKey).slice(0, 128)}`
      : `auto:${op}:${normalized}:${payloadHash}`;
    const prior = this.recent.get(key);
    if (!prior) return { duplicate: false, key, payloadHash };
    if (Date.now() - prior.atMs > (idempotencyKey ? 300_000 : this.windowMs)) return { duplicate: false, key, payloadHash };
    const current = this.computeFileSha256(filePath);
    if (current && prior.receipt.sha256After && current === prior.receipt.sha256After) {
      return { duplicate: true, key, payloadHash, priorReceipt: prior.receipt };
    }
    return { duplicate: false, key, payloadHash };
  }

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
      payloadHash
    };
    if (key) this.recent.set(key, { atMs: Date.now(), receipt });
    try {
      if (fs.existsSync(this.receiptsPath) && fs.statSync(this.receiptsPath).size > this.maxBytes) {
        const backup = `${this.receiptsPath}.1`;
        try { fs.rmSync(backup, { force: true }); } catch {}
        fs.renameSync(this.receiptsPath, backup);
      }
      fs.appendFileSync(this.receiptsPath, JSON.stringify(receipt) + "\n", "utf8");
    } catch {}
    return receipt;
  }
}

const masker = new SecretMasker();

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
